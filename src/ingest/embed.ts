import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { backupIndex, pruneBackups } from "../backup.ts";
import { exportCatalog, readCatalog, type Source } from "../catalog.ts";
import { createSchema, indexExists, indexState, openDatabase, waitForWriterLock, type Db } from "../db.ts";
import { embedDocuments, getEmbedder } from "../embedding.ts";
import { DATA_CHUNKS, DATA_TMP } from "../paths.ts";
import type { VectorProfile } from "../pipeline/embed.ts";
import { loadSource } from "../pipeline/load.ts";
import type { SourceFile } from "../pipeline/types.ts";
import type { Chunk } from "./chunk.ts";

const BATCH = 16;

function formatSeconds(seconds: number): string {
  const s = Math.round(seconds);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

// One line redrawn in place: bar, count, percent, elapsed and time left at the current rate.
// The first batch also loads the model, so the estimate settles after the first minute.
function drawProgress(slug: string, done: number, total: number, startedAt: number): void {
  const width = 30;
  const ratio = total ? done / total : 1;
  const filled = Math.round(ratio * width);
  const elapsed = (performance.now() - startedAt) / 1000;
  const left = done ? (elapsed / done) * (total - done) : 0;
  const eta = done ? `~${formatSeconds(left)} left` : "loading model";
  process.stderr.write(
    `\r${slug} [${"#".repeat(filled)}${"-".repeat(width - filled)}] ${done}/${total} ${Math.floor(ratio * 100)}% ${formatSeconds(elapsed)} elapsed, ${eta}   `,
  );
}

async function listChunkFiles(onlySlug?: string): Promise<{ slug: string; path: string }[]> {
  const names = (await readdir(DATA_CHUNKS)).filter((n) => n.endsWith(".jsonl"));
  return names
    .map((n) => ({ slug: basename(n, ".jsonl"), path: resolve(DATA_CHUNKS, n) }))
    .filter((f) => !onlySlug || f.slug === onlySlug)
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

// The catalog rows of the chunk files. It stops for a source that this script must not write.
function rowsOf(db: Db | null, slugs: string[]): Source[] {
  if (db && indexState(db) === "legacy") {
    throw new Error("this library was made before the catalog tables. Run `node src/cli.ts migrate` first, then run this again.");
  }
  // readCatalog throws the NewerSchemaError of a newer library, and finds no source in an empty one.
  const known = new Map(readCatalog(db).sources.map((source) => [source.slug, source]));
  const unknown = slugs.filter((slug) => !known.has(slug));
  if (unknown.length) throw new Error(`no source row in the library for: ${unknown.join(", ")}. Nothing was written.`);
  const fromJob = db!.prepare("select 1 from sources where slug = ? and job_id is not null");
  const imported = slugs.filter((slug) => fromJob.get(slug));
  if (imported.length) {
    throw new Error(`made by an import job: ${imported.join(", ")}. Use \`node src/cli.ts import\` for it. Nothing was written.`);
  }
  return slugs.map((slug) => known.get(slug)!);
}

// The vectors of one chunk file, written in the layout of a job folder. No database is open meanwhile.
export async function embedBook(source: Source, chunkFile: string, dir: string): Promise<void> {
  const { slug } = source;
  const data = await readFile(chunkFile);
  const chunks = data
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Chunk);
  const fileOf = (extension: string) => join(dir, `${slug}.${extension}`);

  const startedAt = performance.now();
  drawProgress(slug, 0, chunks.length, startedAt);
  await writeFile(fileOf("f32"), "");
  for (let start = 0; start < chunks.length; start += BATCH) {
    const batch = chunks.slice(start, start + BATCH);
    const vectors = await embedDocuments(batch.map((c) => `${c.headings.join(" > ")}\n\n${c.text}`));
    await appendFile(fileOf("f32"), Buffer.concat(vectors.map((v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength))));
    drawProgress(slug, Math.min(start + BATCH, chunks.length), chunks.length, startedAt);
  }
  process.stderr.write("\n");

  const embedder = getEmbedder();
  const profile: VectorProfile = {
    ...embedder.profile,
    batch: "16",
    device: "cpu",
    packageVersion: embedder.packageVersion,
    chunksSha256: createHash("sha256").update(data).digest("hex"),
    total: chunks.length,
    done: chunks.length,
  };
  // No file was dropped and no job made this source, so only its catalog row is known.
  const file: SourceFile = { source, shelf: null, jobId: null, originName: "", originSha256: "", settings: {} };
  await writeFile(fileOf("jsonl"), data);
  await writeFile(fileOf("ids"), chunks.map((chunk) => `${chunk.id}\n`).join(""));
  await writeFile(fileOf("profile.json"), JSON.stringify(profile));
  await writeFile(join(dir, "source.json"), JSON.stringify(file));
}

type Embedded = { slug: string; dir: string; seconds: number };

// The writer lock is held only here, and not while the vectors are made. The run waits for it: the
// vectors took minutes, and whoever holds the lock is done in seconds.
async function writeToIndex(folders: Embedded[]): Promise<void> {
  const lock = await waitForWriterLock();
  try {
    const db = openDatabase();
    try {
      // Asked again: a job may have been promoted while the vectors were made.
      rowsOf(db, folders.map((folder) => folder.slug));
      createSchema(db);
      await backupIndex();
      for (const { slug, dir, seconds } of folders) {
        const { chunks, ms } = loadSource(db, slug, dir);
        console.log(`${slug}: ${chunks} chunks in ${(seconds + ms / 1000).toFixed(0)} s`);
      }
      exportCatalog(db);
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
}

async function main(onlySlug?: string): Promise<void> {
  const files = await listChunkFiles(onlySlug);
  if (!files.length) throw new Error(`no chunk file found${onlySlug ? ` for "${onlySlug}"` : ""}`);

  // Asked before the long part, and under the lock: a run that could not write at its end stops here, and
  // no other writer changes the catalog during the look. Without an index file nothing is opened, so a run
  // that stops here leaves none behind.
  let sources: Source[];
  const lock = await waitForWriterLock();
  try {
    const db = indexExists() ? openDatabase() : null;
    try {
      sources = rowsOf(db, files.map((file) => file.slug));
    } finally {
      db?.close();
    }
  } finally {
    lock.release();
  }

  const folders: Embedded[] = [];
  try {
    await mkdir(DATA_TMP, { recursive: true });
    for (const [i, file] of files.entries()) {
      const folder = { slug: file.slug, dir: await mkdtemp(join(DATA_TMP, `embed-${file.slug}-`)), seconds: 0 };
      folders.push(folder);
      const startedAt = performance.now();
      await embedBook(sources[i]!, file.path, folder.dir);
      folder.seconds = (performance.now() - startedAt) / 1000;
    }
    await writeToIndex(folders);
    pruneBackups();
  } finally {
    for (const { dir } of folders) await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv[2]);
}
