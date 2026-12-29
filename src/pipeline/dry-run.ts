// What an import would make, without the import: the first three stages on a folder of their own for each
// converter, which is removed after. No job is made, the live index is only read and nothing is embedded.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Shelf, Source } from "../catalog.ts";
import { formatStructure, type Structure } from "../convert/structure.ts";
import { DB_PATH, indexExists, openDatabase } from "../db.ts";
import { findDuplicates, readKnownSources, type Duplicate, type KnownSource } from "../guard/duplicates.ts";
import type { ContentFlag, Removed } from "../guard/hygiene.ts";
import { DATA_MARKDOWN, LIBRARY } from "../paths.ts";
import { duplicateSentence, flagSentence } from "../quality/guard.ts";
import { formatQualityReport, type QualityReport } from "../quality/report.ts";
import { chunkStage, qualityFile } from "./chunk.ts";
import { convertStage } from "./convert.ts";
import { detectStage, readDetected } from "./detect.ts";
import { assertJobSlug } from "./jobs.ts";
import type { Job, StageContext } from "./types.ts";

type ConverterRun = {
  converter: string;
  converterVersion: string | null;
  structure: Structure;
  removed: Removed;
  flags: ContentFlag[];
  report: QualityReport;
};
export type DryRun = { type: string; runs: ConverterRun[]; duplicates: Duplicate[] };

// The two hashes of each source in the live library. Nothing is written, and the folder of the index looks
// the same afterwards: a read-only connection leaves the two WAL files of the index behind when they were
// not there, and a writing one removes them when they were, so the kind of connection follows what is
// there. A library from before the catalog has no table of sources, so there is nothing to compare with.
export function knownInLibrary(): KnownSource[] {
  if (!indexExists()) return [];
  const db = openDatabase({ readOnly: existsSync(`${DB_PATH}-wal`) });
  try {
    const table = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'sources'").get();
    return table ? readKnownSources(db, DATA_MARKDOWN).sources : [];
  } finally {
    db.close();
  }
}

export async function dryRun(input: {
  source: Source;
  shelf: Omit<Shelf, "position"> | null;
  originName: string;
  inputPath: string;
  converters?: string[]; // none for the default one
}): Promise<DryRun> {
  // Before any folder is made: the stages name their files after the slug.
  assertJobSlug(input.source.slug);
  const parent = join(LIBRARY, "tmp");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "dry-"));
  try {
    const { converters, ...wanted } = input;
    const runs: ConverterRun[] = [];
    let type = "";
    let hashes: { fileSha256?: string; textSha256?: string } = {};
    for (const [i, converter] of (converters ?? [undefined]).entries()) {
      const own = join(dir, String(i));
      await mkdir(own);
      // The stages read a job, so they get one that is never stored.
      const now = new Date().toISOString();
      const job: Job = {
        ...wanted,
        id: basename(dir),
        slug: input.source.slug,
        shelfId: input.source.shelfId,
        state: "running",
        stage: null,
        error: null,
        settings: converter === undefined ? {} : { converter },
        cancelRequested: false,
        createdAt: now,
        updatedAt: now,
      };
      const ctx: StageContext = {
        job,
        slug: job.slug,
        input: job.inputPath,
        settings: job.settings,
        dir: own,
        report: () => {},
        signal: new AbortController().signal,
      };
      for (const stage of [detectStage, convertStage, chunkStage]) await stage.run(ctx);
      const report = JSON.parse(await readFile(qualityFile(own, job.slug), "utf8")) as QualityReport;
      const { textSha256, ...facts } = JSON.parse(await readFile(join(own, "convert.json"), "utf8")) as Omit<
        ConverterRun,
        "report"
      > & { textSha256: string };
      runs.push({ ...facts, report });
      // The duplicates are asked for the first converter, which is the one that an import would use here.
      if (i === 0) {
        const detected = readDetected(own)!;
        type = detected.type;
        hashes = { fileSha256: detected.sha256, textSha256 };
      }
    }
    return { type, runs, duplicates: findDuplicates(knownInLibrary(), hashes) };
  } finally {
    // Windows keeps a file busy for a moment after it closes.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const REMOVED_NAMES: Record<keyof Removed, string> = {
  zeroWidth: "zero width characters",
  bidi: "text direction marks",
  control: "control characters",
  remoteImages: "remote images",
  htmlComments: "HTML comments",
};

function removedLines(removed: Removed): string[] {
  const found = (Object.keys(REMOVED_NAMES) as (keyof Removed)[]).filter((key) => removed[key] > 0);
  const counts = found.map((key) => `${REMOVED_NAMES[key]} ${removed[key]}`);
  return counts.length ? [`removed by the cleaning: ${counts.join(", ")}`] : [];
}

// The converters beside each other: one column for each, with the numbers aligned to the right.
function tableLines(runs: ConverterRun[]): string[] {
  const levels = [...new Set(runs.flatMap((run) => Object.keys(run.structure.headings)))].sort();
  const row = (name: string, of: (run: ConverterRun) => number) => ({ name, cells: runs.map((run) => String(of(run))) });
  const rows = [
    { name: "", cells: runs.map((run) => run.converter) },
    row("headings", (run) => run.structure.headingsTotal),
    ...levels.map((level) => row(`headings of level ${level}`, (run) => run.structure.headings[level] ?? 0)),
    row("words", (run) => run.structure.words),
    row("longest run with no heading", (run) => run.structure.longestRunWords),
    row("chunks", (run) => run.report.chunks),
    row("tiny chunks", (run) => run.report.tiny.count),
    row("oversized chunks", (run) => run.report.oversized.count),
  ];
  const nameWidth = Math.max(...rows.map(({ name }) => name.length));
  const widths = runs.map((_, i) => Math.max(...rows.map(({ cells }) => cells[i]!.length)));
  return rows.map(({ name, cells }) =>
    [name.padEnd(nameWidth), ...cells.map((cell, i) => cell.padStart(widths[i]!))].join("  "),
  );
}

// The output of a dry run for a person. It holds numbers, ids, headings and slugs, and no text of a passage.
export function formatDryRun({ type, runs, duplicates }: DryRun, slug: string): string[] {
  const [first] = runs;
  const made =
    runs.length > 1
      ? tableLines(runs)
      : [...formatStructure(first!.structure), ...formatQualityReport(first!.report), ...removedLines(first!.removed)];
  return [
    `type: ${type}`,
    ...made,
    ...first!.flags.map(flagSentence),
    ...duplicates.map((duplicate) => duplicateSentence(duplicate, slug)),
  ];
}
