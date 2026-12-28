// A change to how chunks or vectors are made can move the search results of every source, so it is tried on
// a copy of the index and measured with the eval before and after. Only a promote writes the live index.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { backupIndex, pruneBackups, rowsFingerprint } from "../backup.ts";
import { exportCatalog, readCatalog, type Source } from "../catalog.ts";
import {
  acquireWriterLock,
  changeIdOf,
  copyIndexTo,
  indexExists,
  indexState,
  openAppDatabase,
  openDatabase,
  openIndex,
  readMeta,
  replaceIndexFrom,
  touchChangeId,
  waitForWriterLock,
  type Db,
} from "../db.ts";
import { EMBED_DEVICE, getEmbedder } from "../embedding.ts";
import { failpoint } from "../failpoint.ts";
import { mergeSmallChunks, toJsonl, type Chunk } from "../ingest/chunk.ts";
import { UUID } from "../migrate.ts";
import { DATA_CHUNKS, DATA_EXPERIMENTS } from "../paths.ts";
import type { VectorProfile } from "../pipeline/embed.ts";
import { writeFileAtomic } from "../pipeline/files.ts";
import { jobDir } from "../pipeline/jobs.ts";
import { loadSource } from "../pipeline/load.ts";
import { assertPromoteAllowed } from "../pipeline/promote.ts";
import type { SourceFile } from "../pipeline/types.ts";
import { cachedQueryEmbedder } from "./cache.ts";
import { compareRuns, EVAL_MODES, runEval, type EvalResult, type Flip, type Metrics } from "./eval.ts";
import { readGolden } from "./golden.ts";

export type ExperimentSetting = { name: "merge-small-chunks"; minTokens: number };
export type ExperimentState = "ready" | "promoting" | "promoted" | "discarded" | "stale";
export type ChangedSource = {
  slug: string;
  chunkFile: string;
  chunksBefore: number;
  chunksAfter: number;
  reused: number;
  embedded: number;
};
export type Comparison = {
  chunks: { before: number; after: number };
  metrics: { before: EvalResult["metrics"]; after: EvalResult["metrics"] };
  compared: number;
  flips: Flip[];
};
export type Experiment = {
  id: string;
  at: string;
  setting: ExperimentSetting;
  state: ExperimentState;
  baseChangeId: string; // of the live index when the copy was made
  baseRows?: string; // the rows of that index in a few numbers, because not every writer moves the change id
  copyChangeId: string; // of the copy after the changes were loaded
  sources: ChangedSource[];
  comparison: Comparison;
  ms: number;
};

const SETTING_KEY = "chunk_merge_under";
const DEFAULT_UNDER = 50;
const EXPERIMENT_ID = new RegExp(`^${UUID}$`);
// Windows keeps a file busy for a moment after it closes.
const PATIENT = { force: true, recursive: true, maxRetries: 10, retryDelay: 100 };

const NOT_READY = {
  empty: "there is no library to try this on yet. Import a file first.",
  legacy: "the index was made before the catalog tables. Run: node src/cli.ts migrate",
  newer: "the index was made by a newer version of this code. Update the code first.",
};

const folderOf = (id: string) => join(DATA_EXPERIMENTS, id);
const recordOf = (id: string) => join(folderOf(id), "experiment.json");
const copyOf = (id: string) => join(folderOf(id), "index.sqlite");

// Where the chunks of a live source are on disk: the folder of the job that made it, or the chunk folder of
// the old scripts.
export function chunkFileOf(db: Db, slug: string): string {
  const row = db.prepare("select job_id from sources where slug = ?").get(slug) as { job_id: string | null } | undefined;
  if (!row) throw new Error(`there is no source "${slug}" in the library`);
  return join(row.job_id === null ? DATA_CHUNKS : jobDir(row.job_id), `${slug}.jsonl`);
}

// The text that the embed stages make a vector of.
const embeddedText = (headings: string[], text: string) => `${headings.join(" > ")}\n\n${text}`;

type Row = { id: string; headings: string; text: string };

// Null for a file that is missing or broken. The error of the parser is dropped, because it quotes the line,
// and that is text of the book.
function readChunkFile(file: string): Chunk[] | null {
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    return lines.map((line) => JSON.parse(line) as Chunk);
  } catch {
    return null;
  }
}

// The experiment writes new rows from the chunk file, so the file has to hold what the index holds. A file
// that drifted would bring other changes into the copy, and they would be measured and promoted unseen.
const rowsOf = (index: Db, slug: string) =>
  index.prepare("select id, headings, text from chunks where book = ? order by rowid").all(slug) as Row[];

// True when the rows are these chunks, in their order.
function sameChunks(chunks: Chunk[] | null, rows: Row[]): chunks is Chunk[] {
  return (
    chunks?.length === rows.length &&
    chunks.every((chunk, i) => {
      const row = rows[i]!;
      return row.id === chunk.id && row.text === chunk.text && row.headings === JSON.stringify(chunk.headings);
    })
  );
}

function checkedSource(copy: Db, slug: string): { file: string; chunks: Chunk[]; rows: Row[] } {
  const file = chunkFileOf(copy, slug);
  const chunks = readChunkFile(file);
  const rows = rowsOf(copy, slug);
  if (!sameChunks(chunks, rows)) {
    throw new Error(
      `the chunk file of "${slug}" (${file}) does not hold the chunks that the index has, so nothing was changed. Chunk and embed that source again, or name the other sources with --only.`,
    );
  }
  return { file, chunks, rows };
}

// A vector depends on nothing but the text that was embedded, so a chunk with the same text keeps it. The
// texts come from the rows, because those are what the vectors were made of.
function storedVectors(copy: Db, rows: Row[]): Map<string, Uint8Array> {
  const select = copy.prepare("select embedding from chunks_vec where id = ?");
  return new Map(
    rows.flatMap((row) => {
      const found = select.get(row.id) as { embedding: Uint8Array } | undefined;
      return found ? [[embeddedText(JSON.parse(row.headings) as string[], row.text), found.embedding] as const] : [];
    }),
  );
}

// The other chunks are embedded one a call, as the embed stage of an import does it.
async function vectorsOf(chunks: Chunk[], stored: Map<string, Uint8Array>) {
  const embedder = getEmbedder();
  const vectors: Uint8Array[] = [];
  let embedded = 0;
  for (const chunk of chunks) {
    const text = embeddedText(chunk.headings, chunk.text);
    let vector = stored.get(text);
    if (!vector) {
      const [made] = await embedder.embedDocuments([text]);
      vector = new Uint8Array(made!.buffer, made!.byteOffset, made!.byteLength);
      embedded++;
    }
    vectors.push(vector);
  }
  return { vectors, reused: chunks.length - embedded, embedded };
}

// The files of one source in the layout that loadSource reads. A job id of null leaves the catalog row of
// the source as it is.
async function writeSourceFolder(folder: string, source: Source, chunks: Chunk[], vectors: Uint8Array[]): Promise<void> {
  const embedder = getEmbedder();
  const data = toJsonl(chunks);
  const profile: VectorProfile = {
    ...embedder.profile,
    batch: "mixed",
    device: EMBED_DEVICE,
    packageVersion: embedder.packageVersion,
    chunksSha256: createHash("sha256").update(data).digest("hex"),
    total: chunks.length,
    done: chunks.length,
  };
  const file: SourceFile = { source, shelf: null, jobId: null, originName: "", originSha256: "", settings: {} };
  const write = (name: string, content: string | Uint8Array) => writeFile(join(folder, name), content);
  await mkdir(folder, { recursive: true });
  await write(`${source.slug}.jsonl`, data);
  await write(`${source.slug}.ids`, chunks.map((chunk) => `${chunk.id}\n`).join(""));
  await write(`${source.slug}.f32`, Buffer.concat(vectors));
  await write(`${source.slug}.profile.json`, JSON.stringify(profile));
  await write("source.json", JSON.stringify(file));
}

// Everything that can be refused without a copy is refused before one is made. The live index is only read.
// It is not opened read only, because such a connection leaves the two WAL files beside the index.
async function copyLiveIndex(id: string, setting: ExperimentSetting, only?: string[]): Promise<Source[]> {
  if (!indexExists()) throw new Error(NOT_READY.empty);
  const live = openDatabase();
  try {
    const state = indexState(live);
    if (state !== "current") throw new Error(NOT_READY[state]);
    if (readMeta(live)[SETTING_KEY] === String(setting.minTokens)) {
      throw new Error(
        `the library already merges chunks under ${setting.minTokens} tokens, so there is nothing to try. Use another number with --under.`,
      );
    }
    const { sources } = readCatalog(live);
    const unknown = only?.find((slug) => !sources.some((source) => source.slug === slug));
    if (unknown !== undefined) throw new Error(`there is no source "${unknown}" in the library`);
    await copyIndexTo(live, copyOf(id));
    return only ? sources.filter((source) => only.includes(source.slug)) : sources;
  } finally {
    live.close();
  }
}

const countChunks = (db: Db) => (db.prepare("select count(*) as n from chunks").get() as { n: number }).n;

const saveRecord = (record: Experiment) =>
  writeFileAtomic(recordOf(record.id), `${JSON.stringify(record, null, 2)}\n`);

export async function runExperiment(
  setting: ExperimentSetting,
  options: { sources?: string[]; onProgress?: (line: string) => void } = {},
): Promise<Experiment> {
  const { minTokens } = setting;
  if (!Number.isInteger(minTokens) || minTokens < 1) throw new Error("--under takes a whole number of 1 or more");
  const progress = options.onProgress ?? (() => {});
  const startedAt = performance.now();
  const id = randomUUID();
  // The id comes first, so a person can discard what a run that fails leaves behind.
  progress(`experiment ${id}: copying the index`);
  const wanted = await copyLiveIndex(id, setting, options.sources);

  const copy = openIndex(copyOf(id));
  const appDb = openAppDatabase();
  let record: Experiment;
  try {
    // Read from the copy, so it names the very state that was copied.
    const baseChangeId = changeIdOf(copy);
    const baseRows = rowsFingerprint(copy);
    // Every source is checked before the first one is changed.
    const checked = wanted.map((source) => ({ source, ...checkedSource(copy, source.slug) }));

    const questions = readGolden();
    const { embed } = cachedQueryEmbedder(appDb);
    progress("measuring before the change");
    const before = await runEval(copy, questions, { embed });
    const chunksBefore = countChunks(copy);

    const sources: ChangedSource[] = [];
    for (const { source, file, chunks, rows } of checked) {
      const merged = mergeSmallChunks(chunks, minTokens);
      // A merge always makes the list shorter.
      if (merged.length === chunks.length) continue;
      const { slug } = source;
      progress(`${slug}: ${chunks.length} chunks become ${merged.length}`);
      const { vectors, reused, embedded } = await vectorsOf(merged, storedVectors(copy, rows));
      const folder = join(folderOf(id), slug);
      await writeSourceFolder(folder, source, merged, vectors);
      loadSource(copy, slug, folder);
      sources.push({ slug, chunkFile: file, chunksBefore: chunks.length, chunksAfter: merged.length, reused, embedded });
    }
    copy.prepare("insert or replace into meta (key, value) values (?, ?)").run(SETTING_KEY, String(minTokens));
    // Also when no source changed, so that the copy never has the change id of the index it was made from.
    const copyChangeId = touchChangeId(copy);

    progress("measuring after the change");
    const after = await runEval(copy, questions, { embed });
    record = {
      id,
      at: new Date().toISOString(),
      setting,
      state: "ready",
      baseChangeId,
      baseRows,
      copyChangeId,
      sources,
      comparison: {
        chunks: { before: chunksBefore, after: countChunks(copy) },
        metrics: { before: before.metrics, after: after.metrics },
        ...compareRuns(before, after),
      },
      ms: Math.round(performance.now() - startedAt),
    };
  } finally {
    appDb.close();
    copy.close();
  }
  // Written last: a run that failed or was killed leaves no record.
  await saveRecord(record);
  return record;
}

export function readExperiment(id: string): Experiment | null {
  // The id becomes part of a path, so it has to be one that this code made.
  if (!EXPERIMENT_ID.test(id) || !existsSync(recordOf(id))) return null;
  return JSON.parse(readFileSync(recordOf(id), "utf8")) as Experiment;
}

// The oldest comes first.
export function listExperiments(): Experiment[] {
  if (!existsSync(DATA_EXPERIMENTS)) return [];
  return readdirSync(DATA_EXPERIMENTS)
    .flatMap((name) => readExperiment(name) ?? [])
    .sort((a, b) => a.at.localeCompare(b.at));
}

function knownExperiment(id: string): Experiment {
  const record = readExperiment(id);
  if (!record) throw new Error(`there is no experiment "${id}". Run node src/cli.ts experiment list to see them.`);
  return record;
}

const ratiosOf = ({ total, hit1, recall5, reciprocalSum }: Metrics) =>
  [hit1, recall5, reciprocalSum].map((sum) => (sum / (total || 1)).toFixed(3).padEnd(10)).join("");

// The output of the command. It holds question texts, counts and slugs, and nothing of a chunk.
export function formatExperiment(experiment: Experiment): string[] {
  const { id, state, setting, sources, comparison } = experiment;
  const { chunks, metrics, compared, flips } = comparison;
  const names = `${"hit@1".padEnd(10)}${"recall@5".padEnd(10)}${"MRR@5".padEnd(10)}`;
  const rows: [string, string, string][] = [
    ["", "Before", "After"],
    ["chunks", String(chunks.before), String(chunks.after)],
    ["", names, names],
  ];
  for (const mode of EVAL_MODES) {
    const [before, after] = [metrics.before[mode], metrics.after[mode]];
    for (const shelf of Object.keys(after.shelves)) {
      rows.push([`${mode} ${shelf}`, ratiosOf(before.shelves[shelf]!), ratiosOf(after.shelves[shelf]!)]);
    }
    rows.push([`${mode} all shelves`, ratiosOf(before.all), ratiosOf(after.all)]);
  }
  const width = Math.max(...rows.map(([label]) => label.length));

  return [
    `experiment ${id} (${state}): merge chunks under ${setting.minTokens} tokens into a neighbour`,
    ...rows.map(([label, before, after]) => `  ${label.padEnd(width)}  ${before.padEnd(32)}${after}`.trimEnd()),
    compared
      ? `questions compared: ${compared}, answers that moved: ${flips.length}`
      : "no golden question counts in this library, so the eval measured nothing",
    ...flips.map(({ mode, question, before, after }) => `  ${mode}: ${question} (${before ?? "miss"} to ${after ?? "miss"})`),
    sources.length ? "changed sources:" : "no source has a chunk to merge",
    ...sources.map(
      (s) => `  ${s.slug}: ${s.chunksBefore} to ${s.chunksAfter} chunks, ${s.reused} vectors reused, ${s.embedded} embedded`,
    ),
  ];
}

// The change id of the live index and its rows in a few numbers. Both are empty when there is no index, or
// one that this version cannot read.
function liveState(): { changeId: string; rows: string } {
  if (!indexExists()) return { changeId: "", rows: "" };
  const db = openDatabase();
  try {
    return indexState(db) === "current" ? { changeId: changeIdOf(db), rows: rowsFingerprint(db) } : { changeId: "", rows: "" };
  } finally {
    db.close();
  }
}

// True when the index holds for this source exactly the chunks that this experiment made.
function holdsMadeChunks(index: Db, id: string, slug: string): boolean {
  return sameChunks(readChunkFile(join(folderOf(id), slug, `${slug}.jsonl`)), rowsOf(index, slug));
}

// The files on disk follow the index. The old chunk file is kept first, and only once: a second promote
// after a kill must not keep the new file as the old one. A file that is gone has nothing to keep, and it
// must not stop a promote whose index is live already.
async function promoteSourceFiles(id: string, slug: string, liveFile: string): Promise<void> {
  const made = join(folderOf(id), slug);
  const kept = join(made, `${slug}.before.jsonl`);
  if (!existsSync(kept) && existsSync(liveFile)) await writeFileAtomic(kept, readFileSync(liveFile));
  mkdirSync(dirname(liveFile), { recursive: true });
  // A job folder also keeps the ids, vectors and profile of what is live. The old scripts keep the chunks only.
  const extensions = dirname(liveFile) === DATA_CHUNKS ? ["jsonl"] : ["jsonl", "ids", "f32", "profile.json"];
  for (const extension of extensions) {
    const name = `${slug}.${extension}`;
    await writeFileAtomic(join(dirname(liveFile), name), readFileSync(join(made, name)));
  }
}

async function promoteLocked(id: string, log: (line: string) => void): Promise<void> {
  const record = knownExperiment(id);
  if (record.state === "stale") {
    throw new Error(`experiment ${id} is stale: the library changed since it was made. Run the experiment again.`);
  }
  if (record.state !== "ready" && record.state !== "promoting") {
    throw new Error(`experiment ${id} is ${record.state} already, so there is nothing to promote`);
  }

  const stale = async (): Promise<never> => {
    await saveRecord({ ...record, state: "stale" });
    throw new Error(
      `the library changed since experiment ${id} was made, so nothing was promoted. Run the experiment again.`,
    );
  };
  const live = liveState();
  const atBase = live.changeId === record.baseChangeId && live.rows === record.baseRows;
  // A promote that was killed after it replaced the index only has the files and the record left to do.
  let replaced = record.state === "promoting" && live.changeId === record.copyChangeId;
  if (atBase) {
    const { name, reused } = await backupIndex();
    log(`backup ${reused ? "used again, the index has not changed" : "made"}: ${name}`);
    await saveRecord({ ...record, state: "promoting" });
    failpoint("experiment:before-replace");
    await replaceIndexFrom(copyOf(id));
    failpoint("experiment:after-replace");
    replaced = true;
  } else if (record.state === "ready") {
    await stale();
  }

  // From here on the state is "promoting". When the index is at neither state, the promote was killed and
  // the library went on since, and the rows tell which: a source that the index still holds as this
  // experiment made it gets its files, so that the index and the files are of one state again, and a source
  // that was imported again since keeps the files of that import.
  const index = openDatabase();
  let finished = 0;
  let chunks: number;
  try {
    for (const { slug } of record.sources) {
      if (!holdsMadeChunks(index, id, slug)) continue;
      await promoteSourceFiles(id, slug, chunkFileOf(index, slug));
      finished++;
      failpoint("experiment:after-source");
    }
    // No source holds what the experiment made, so the kill came before the index was replaced.
    if (!replaced && !finished) await stale();
    exportCatalog(index);
    chunks = countChunks(index);
  } finally {
    index.close();
  }
  await saveRecord({ ...record, state: "promoted" });
  // Only now, so a promote that failed never pushed out a state worth going back to.
  pruneBackups();
  const skipped = record.sources.length - finished;
  if (skipped) log(`${skipped} of its sources changed again since, so their files stay as they are`);
  log(`promoted experiment ${id}: the library holds ${chunks} chunks now`);
}

export async function promoteExperiment(id: string, log: (line: string) => void): Promise<void> {
  // An experiment also replaces chunk files, and it reads its copy from its own folder.
  assertPromoteAllowed(["chunks", "experiments"]);
  const lock = await waitForWriterLock();
  try {
    await promoteLocked(id, log);
  } finally {
    lock.release();
  }
}

export function discardExperiment(id: string): void {
  // Under the lock, so the folder is never removed in the middle of its own promote.
  const lock = acquireWriterLock();
  try {
    // Only a folder that is listed here by exactly this name is removed.
    const listed = existsSync(DATA_EXPERIMENTS) ? readdirSync(DATA_EXPERIMENTS) : [];
    if (!EXPERIMENT_ID.test(id) || !listed.includes(id)) throw new Error(`there is no experiment "${id}"`);
    if (readExperiment(id)?.state === "promoting") {
      throw new Error(
        `experiment ${id} is in the middle of a promote, so it stays. Finish it with: node src/cli.ts experiment promote ${id}`,
      );
    }
    rmSync(folderOf(id), PATIENT);
  } finally {
    lock.release();
  }
}

const USAGE =
  "usage: node src/cli.ts experiment run merge-small-chunks [--under <n>] [--only <slug>]... | list | show <id> | promote <id> | discard <id>";

function readArgs(args: string[]) {
  try {
    return parseArgs({
      args,
      options: { under: { type: "string" }, only: { type: "string", multiple: true } },
      allowPositionals: true,
    });
  } catch {
    throw new Error(USAGE);
  }
}

export async function experimentCommand(args: string[], log: (line: string) => void): Promise<void> {
  const { values, positionals } = readArgs(args);
  const [verb, target, ...rest] = positionals;
  const hasFlags = values.under !== undefined || values.only !== undefined;
  if (rest.length || (hasFlags && verb !== "run")) throw new Error(USAGE);

  if (verb === "run" && target === "merge-small-chunks") {
    const setting = { name: target, minTokens: Number(values.under ?? DEFAULT_UNDER) } as const;
    const experiment = await runExperiment(setting, { sources: values.only, onProgress: log });
    for (const line of formatExperiment(experiment)) log(line);
    log(`experiment ${experiment.id} is ready. Promote it with: node src/cli.ts experiment promote ${experiment.id}`);
    log(`Or throw it away with: node src/cli.ts experiment discard ${experiment.id}`);
  } else if (verb === "list" && target === undefined) {
    const experiments = listExperiments();
    if (!experiments.length) log("there is no experiment yet");
    for (const { id, state, at, setting, comparison } of experiments) {
      const { before, after } = comparison.chunks;
      log(`${id}  ${state}  ${at}  merge chunks under ${setting.minTokens}: ${before} to ${after} chunks`);
    }
  } else if (verb === "show" && target !== undefined) {
    for (const line of formatExperiment(knownExperiment(target))) log(line);
  } else if (verb === "promote" && target !== undefined) {
    await promoteExperiment(target, log);
  } else if (verb === "discard" && target !== undefined) {
    discardExperiment(target);
    log(`discarded experiment ${target}`);
  } else {
    throw new Error(USAGE);
  }
}
