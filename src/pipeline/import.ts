// What an import needs before its job runs: the names made from a file name, the stop for a file that the
// library holds already, and the row of the job. The command line and the app call the same functions here,
// so both stop at the same moment with the same sentence.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename, extname } from "node:path";
import { readCatalog, type Catalog, type Source } from "../catalog.ts";
import { indexExists, openAppDatabase, openDatabase, type Db } from "../db.ts";
import { findDuplicates } from "../guard/duplicates.ts";
import { knownInLibrary } from "./dry-run.ts";
import { acquireRunnerLock, createJob, listJobs, markInterrupted, RunnerLockTaken } from "./jobs.ts";
import type { JobState } from "./types.ts";

// A job in one of these states holds its slug, so no second job may import the same slug.
export const HOLDS_SLUG: JobState[] = ["queued", "running", "interrupted", "review"];
export const RESUMABLE: JobState[] = ["queued", "interrupted", "failed", "canceled"];
export const notResumable = (id: string, state: JobState) =>
  `job ${id} is ${state}, and only a queued, interrupted, failed or canceled job can be resumed`;
// A new shelf gets a search tool named after its id, so the id has the same rule as a slug.
export const SHELF_ID = /^[a-z0-9-]+$/;

// A killed worker leaves its job as running. Holding the runner lock proves that no worker is alive.
export function markDeadJobs(db: Db): void {
  let lock: { release(): void };
  try {
    lock = acquireRunnerLock();
  } catch (error) {
    if (error instanceof RunnerLockTaken) return;
    throw error;
  }
  try {
    markInterrupted(db);
  } finally {
    lock.release();
  }
}

// From the name of a file, with or without its folders.
export const slugOf = (file: string) =>
  basename(file, extname(file))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export const titleOf = (slug: string) =>
  slug
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

// What the live library knows about its shelves and sources. A library without an index knows nothing.
export function liveCatalog(): Catalog {
  const db = indexExists() ? openDatabase({ readOnly: true }) : null;
  try {
    return readCatalog(db);
  } finally {
    db?.close();
  }
}

// Read as a stream, because the size of the file is checked only when the job runs.
export async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file)) hash.update(part as Buffer);
  return hash.digest("hex");
}

// A file that the library holds already stops before a job is made, so that nothing is converted twice by
// mistake.
export async function refuseKnownFile(file: string): Promise<void> {
  const [found] = findDuplicates(knownInLibrary(), { fileSha256: await sha256Of(file) });
  if (found) {
    throw new Error(`this file is already in the library as "${found.slug}". To import it again, add --allow-duplicate.`);
  }
}

export type ImportRequest = {
  source: Source;
  hasTitle: boolean; // false when the title was only made from the slug
  file: string;
  originName: string; // the name that the file had, kept as text
  converter?: string;
  allowDuplicate: boolean;
  newShelf?: { title: string; description: string }; // used only when the shelf is not in the library yet
};

// Makes the job row of an import and gives its id.
export function createImportJob({ source: wanted, hasTitle, file, originName, converter, allowDuplicate, newShelf }: ImportRequest): string {
  const catalog = liveCatalog();
  const known = catalog.sources.find((source) => source.slug === wanted.slug);
  if (known && known.shelfId !== wanted.shelfId) {
    throw new Error(
      `"${wanted.slug}" is on the shelf "${known.shelfId}" in the library. Import it with --shelf ${known.shelfId}, or pick another --slug.`,
    );
  }
  // A source that is in the library keeps what its row says: its kind, its licence note and whether it is
  // for local use only. The import brings new text, and a new title only when one was given.
  const source: Source = known
    ? { ...known, ...(hasTitle ? { title: wanted.title, shortTitle: wanted.shortTitle } : {}) }
    : wanted;
  const { slug, shelfId } = source;
  const shelf = catalog.shelves.some((row) => row.id === shelfId)
    ? null
    : {
        id: shelfId,
        toolName: `search_${shelfId.replaceAll("-", "_")}_knowledge`,
        title: newShelf?.title ?? shelfId,
        description: newShelf?.description ?? `Search the sources on the ${shelfId} shelf.`,
        guarded: false,
      };
  const db = openAppDatabase();
  try {
    // So that the line below names the state that the other job is really in.
    markDeadJobs(db);
    const other = listJobs(db).find((job) => job.slug === slug && HOLDS_SLUG.includes(job.state));
    if (other) {
      throw new Error(`job ${other.id} already imports "${slug}" and is ${other.state}. Deal with that job first, or pick another --slug.`);
    }
    const settings = { ...(converter !== undefined && { converter }), ...(allowDuplicate && { allowDuplicate }) };
    return createJob(db, { source, shelf, originName, inputPath: file, settings }).id;
  } finally {
    db.close();
  }
}
