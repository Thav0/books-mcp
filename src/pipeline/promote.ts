// The two ways out of review. Promote loads the files of a job into the live index with the same
// loadSource that filled the guard copy, so what was checked on the copy is what goes live. Discard throws
// the job away. The index decides what is live, and the job row only keeps the history.
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backupIndex, pruneBackups } from "../backup.ts";
import { exportCatalog } from "../catalog.ts";
import {
  acquireWriterLock,
  changeIdOf,
  createCatalogTables,
  createSchema,
  DB_PATH,
  enableWal,
  indexExists,
  indexState,
  openDatabase,
  waitForWriterLock,
  WriterLockTaken,
  type Db,
} from "../db.ts";
import { getEmbedder } from "../embedding.ts";
import { failpoint } from "../failpoint.ts";
import { UUID } from "../migrate.ts";
import { FIXTURE_MARKER, isFixtureLibrary, LIBRARY } from "../paths.ts";
import { writeFileAtomic } from "./files.ts";
import { guardCopyOf, removeGuardCopy, stageSource } from "./index.ts";
import { finishJob, getJob, jobDir, listJobs, setJobError } from "./jobs.ts";
import { loadSource, VectorProfileMismatch } from "./load.ts";
import type { Job } from "./types.ts";

const JOB_ID = new RegExp(`^${UUID}$`);
// Windows keeps a file busy for a moment after it closes.
const PATIENT = { force: true, recursive: true, maxRetries: 10, retryDelay: 100 };

type Log = (line: string) => void;
type Staged = { baseChangeId: string | null; chunks: number };

// The id becomes part of two paths that are deleted, so it has to be an id that this code made.
function jobOf(appDb: Db, jobId: string): Job {
  if (!JOB_ID.test(jobId)) throw new Error(`"${jobId}" is not a job id`);
  const job = getJob(appDb, jobId);
  if (!job) throw new Error(`there is no job "${jobId}"`);
  return job;
}

// Until the guard checks an import before it goes live, only a test library can be changed this way.
export function assertPromoteAllowed(): void {
  if (!isFixtureLibrary()) {
    throw new Error(
      `promote is not open for a real library yet: it waits for the guard that checks an import before it goes live. ${LIBRARY} has no ${FIXTURE_MARKER} marker, so nothing was changed.`,
    );
  }
  // A marker beside a link into another library would open that library: promote writes the index, a
  // backup and the catalog file, and it removes old backups. The link itself is asked, and not where it
  // leads, so one that leads nowhere yet is refused too.
  for (const name of ["db", "db/books.sqlite", "backups", "tmp", "jobs", "catalog.json"]) {
    if (lstatSync(join(LIBRARY, name), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`${join(LIBRARY, name)} is a link, so promote stays closed and nothing was changed`);
    }
  }
}

// For a command that works for minutes and would only then find out that the index cannot take its result.
export function assertIndexReady(): void {
  liveIndexNow();
}

// The ids of the jobs whose source is in the live index now.
export function liveJobIds(): Set<string> {
  if (!indexExists()) return new Set();
  // Not read-only: such a connection leaves the two WAL files beside the index when it is the only one.
  const db = openDatabase();
  try {
    if (indexState(db) !== "current") return new Set();
    const rows = db.prepare("select job_id from sources where job_id is not null").all() as { job_id: string }[];
    return new Set(rows.map((row) => row.job_id));
  } finally {
    db.close();
  }
}

export function isLive(job: Job): boolean {
  return liveJobIds().has(job.id);
}

// The catalog file is a copy of what the index says, for a person to read. A source that is live stays
// live when the copy cannot be written, so this never fails a promote.
function writeCatalogFile(db: Db, log: Log): void {
  try {
    exportCatalog(db);
  } catch (error) {
    log(
      `catalog.json could not be written (${(error as Error).message}). The index is right, and the next promote writes the file again.`,
    );
  }
}

// A promote that was killed after its commit left its job in review. The index knows better. For a caller
// that holds the writer lock. The steps are those of the end of a promote, in the same order: the job is
// marked last, so a kill in here is found again by the next call.
function reconcileLocked(appDb: Db): void {
  const waiting = listJobs(appDb).filter((job) => job.state === "review");
  if (!waiting.length) return;
  const live = liveJobIds();
  const promoted = waiting.filter((job) => live.has(job.id));
  if (!promoted.length) return;
  const db = openDatabase();
  try {
    writeCatalogFile(db, () => {});
  } finally {
    db.close();
  }
  for (const job of promoted) {
    removeGuardCopy(job.id);
    finishJob(appDb, job.id, "done");
  }
}

export function reconcileJobs(appDb: Db): void {
  if (!listJobs(appDb).some((job) => job.state === "review")) return;
  let lock: { release(): void };
  try {
    lock = acquireWriterLock();
  } catch (error) {
    // A promote is at work, and it leaves its job and the catalog file right by itself.
    if (error instanceof WriterLockTaken) return;
    throw error;
  }
  try {
    reconcileLocked(appDb);
  } finally {
    lock.release();
  }
}

// What the live index is right now. The caller holds the writer lock, so it stays that way.
function liveIndexNow(): { changeId: string | null; hasChunks: boolean } {
  if (!indexExists()) return { changeId: null, hasChunks: false };
  const db = openDatabase();
  try {
    const state = indexState(db);
    if (state === "empty") return { changeId: null, hasChunks: false };
    if (state === "legacy") {
      throw new Error(`the index at ${DB_PATH} was made before the catalog tables. Run: node src/cli.ts migrate`);
    }
    if (state === "newer") throw new Error(`the index at ${DB_PATH} was made by a newer version of this code`);
    return { changeId: changeIdOf(db), hasChunks: db.prepare("select 1 from chunks limit 1").get() !== undefined };
  } finally {
    db.close();
  }
}

function readStaged(dir: string): Staged | null {
  const file = join(dir, "index.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Staged) : null;
}

// The vectors of this job are of no use to this index, so the job goes back to the embed stage.
function sendBackToEmbed(appDb: Db, job: Job): never {
  const message = `the vectors of job ${job.id} were made with another embedding model than the index has now, so nothing was promoted. Embed again with: node src/cli.ts jobs resume ${job.id}`;
  // The state goes first. After a kill in here the job can be resumed, and a resume finds out by itself
  // that the vectors it still has do not fit the index.
  finishJob(appDb, job.id, "interrupted", message);
  const dir = jobDir(job.id);
  // The profile goes first: without it no later run can take the old vectors for its own.
  for (const name of [`${job.slug}.profile.json`, `${job.slug}.f32`, `${job.slug}.ids`, "index.json"]) {
    rmSync(join(dir, name), PATIENT);
  }
  removeGuardCopy(job.id);
  throw new Error(message);
}

async function promoteLocked(appDb: Db, job: Job, log: Log): Promise<void> {
  const dir = jobDir(job.id);
  const before = liveIndexNow();

  // A guard copy made from another state of the index lacks what was promoted since, so what was checked
  // on it is not what would go live. It is made again from the index of this moment.
  const staged = readStaged(dir);
  if (!staged || staged.baseChangeId !== before.changeId || !existsSync(guardCopyOf(job.id))) {
    try {
      const again = await stageSource(job, dir);
      await writeFileAtomic(join(dir, "index.json"), `${JSON.stringify(again, null, 2)}\n`);
    } catch (error) {
      if (error instanceof VectorProfileMismatch) sendBackToEmbed(appDb, job);
      throw error;
    }
    log("staged again: the index has changed since this job was staged");
  }

  // Nothing is written when the backup fails. An index without a chunk has nothing to go back to.
  if (before.hasChunks) {
    const { name, reused } = await backupIndex();
    log(`backup ${reused ? "used again, the index has not changed" : "made"}: ${name}`);
  }
  failpoint("promote:after-backup");

  const live = openDatabase();
  let loaded: { chunks: number; ms: number };
  try {
    if (before.changeId === null) {
      // A library without an index gets one here, in one transaction: a kill leaves no table or all of
      // them, and never a half made index that no command can read. When the load below fails, the new
      // index stays behind with no source in it, and every command reads it as the empty library it was.
      enableWal(live);
      live.exec("begin immediate");
      try {
        createSchema(live);
        failpoint("promote:in-new-index");
        createCatalogTables(live, getEmbedder().profile);
        live.exec("commit");
      } catch (error) {
        if (live.isTransaction) live.exec("rollback");
        throw error;
      }
    }
    try {
      loaded = loadSource(live, job.slug, dir);
    } catch (error) {
      if (error instanceof VectorProfileMismatch) sendBackToEmbed(appDb, job);
      throw error;
    }
    failpoint("promote:after-commit");
    // From here on the source is live, and every step below only tidies up. The job is marked last: after
    // a kill before that, it waits in review with its source live, and the next command tidies up the
    // same way.
    writeCatalogFile(live, log);
  } finally {
    live.close();
  }
  removeGuardCopy(job.id);
  failpoint("promote:before-done");
  finishJob(appDb, job.id, "done");
  // Only now, so a promote that failed never pushed out a state worth going back to.
  pruneBackups();
  log(`promoted: ${job.slug}, ${loaded.chunks} chunks, the index was locked for ${Math.round(loaded.ms)} ms`);
}

export async function promoteJob(appDb: Db, jobId: string, log: Log): Promise<void> {
  assertPromoteAllowed();
  jobOf(appDb, jobId);
  const lock = await waitForWriterLock();
  try {
    // Read under the lock, so a promote of the same job that just ended is seen.
    reconcileLocked(appDb);
    const job = jobOf(appDb, jobId);
    if (isLive(job)) throw new Error(`job ${jobId} is live already: its source is in the index`);
    // A done job that is not live was taken out of the index by a restore, and it can go in again.
    if (job.state !== "review" && job.state !== "done") {
      throw new Error(`job ${jobId} is ${job.state}, and only a job that waits for review can be promoted`);
    }
    try {
      await promoteLocked(appDb, job, log);
    } catch (error) {
      // The job keeps the line, for whoever looks at it later. A job that was sent back has its own.
      const now = getJob(appDb, jobId);
      if (now && (now.state === "review" || now.state === "done")) setJobError(appDb, jobId, (error as Error).message);
      throw error;
    }
  } finally {
    lock.release();
  }
}

// Removes the guard copy and the folder of the job, and nothing else. It never touches an index.
export function discardJob(appDb: Db, jobId: string, log: Log): void {
  jobOf(appDb, jobId);
  // A promote holds this lock from its first look at the job to its last step, so the two never mix.
  const lock = acquireWriterLock();
  try {
    reconcileLocked(appDb);
    const job = jobOf(appDb, jobId);
    if (isLive(job)) throw new Error(`job ${jobId} is live: its source is in the index, so nothing was removed`);
    if (job.state === "running" || job.state === "queued") {
      throw new Error(`job ${jobId} is ${job.state}. Cancel it first: node src/cli.ts jobs cancel ${jobId}`);
    }
    // The state changes first and in one statement, so a worker that claims the job now is refused or wins.
    if (job.state !== "discarded") finishJob(appDb, jobId, "discarded");
    removeGuardCopy(jobId);
    rmSync(jobDir(jobId), PATIENT);
    log(`job ${jobId} is discarded: its guard copy and its folder are removed`);
  } finally {
    lock.release();
  }
}
