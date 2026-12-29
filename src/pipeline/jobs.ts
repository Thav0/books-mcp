// The job store: one row in app.sqlite for each import, its events, and the lock of the one runner.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { assertSlug, type Shelf, type Source } from "../catalog.ts";
import { acquireFileLock, type Db } from "../db.ts";
import { DATA_DB, LIBRARY } from "../paths.ts";
import type { Job, JobSettings, JobState, StageName } from "./types.ts";

export const JOBS_DIR = resolve(LIBRARY, "jobs");
export const RUNNER_LOCK_PATH = resolve(DATA_DB, "runner.lock");

export function jobDir(id: string): string {
  return resolve(JOBS_DIR, id);
}

type FinishedState = Exclude<JobState, "queued" | "running">;

// For each state that a job can be given, the states that it may come from.
const FROM: Record<FinishedState, JobState[]> = {
  review: ["running"],
  failed: ["running"],
  canceled: ["running"],
  // A promote that finds vectors of another model sends its job back to the embed stage.
  interrupted: ["running", "review", "done"],
  // A restore can take a done job out of the index, and then it is promoted a second time.
  done: ["review", "done"],
  discarded: ["review", "failed", "canceled", "interrupted", "done"],
};

type JobRow = {
  id: string;
  slug: string;
  shelf_id: string;
  origin_name: string;
  input_path: string;
  state: JobState;
  stage: StageName | null;
  error: string | null;
  source_json: string;
  shelf_json: string | null;
  settings_json: string;
  cancel_requested: number;
  created_at: string;
  updated_at: string;
};

const now = () => new Date().toISOString();

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    slug: row.slug,
    shelfId: row.shelf_id,
    originName: row.origin_name,
    inputPath: row.input_path,
    state: row.state,
    stage: row.stage,
    error: row.error,
    source: JSON.parse(row.source_json),
    shelf: row.shelf_json === null ? null : JSON.parse(row.shelf_json),
    settings: JSON.parse(row.settings_json),
    cancelRequested: row.cancel_requested === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// The slug becomes part of file names in the folder of the work, where one name is taken already. Every
// way into the stages asks this first: a slug with a path in it would write outside that folder.
export function assertJobSlug(slug: string): void {
  assertSlug(slug);
  if (slug === "original") {
    throw new Error('a source cannot have the slug "original": the copy of the dropped file has that name');
  }
}

export function createJob(
  db: Db,
  input: { source: Source; shelf: Omit<Shelf, "position"> | null; originName: string; inputPath: string; settings?: JobSettings },
): Job {
  assertJobSlug(input.source.slug);
  const id = randomUUID();
  const at = now();
  db.prepare(
    `insert into jobs (id, slug, shelf_id, origin_name, input_path, state, source_json, shelf_json, settings_json, created_at, updated_at)
     values (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.source.slug,
    input.source.shelfId,
    input.originName,
    input.inputPath,
    JSON.stringify(input.source),
    input.shelf === null ? null : JSON.stringify(input.shelf),
    JSON.stringify(input.settings ?? {}),
    at,
    at,
  );
  return getJob(db, id)!;
}

export function getJob(db: Db, id: string): Job | undefined {
  const row = db.prepare("select * from jobs where id = ?").get(id) as JobRow | undefined;
  return row && toJob(row);
}

export function listJobs(db: Db): Job[] {
  // The row id orders two jobs of the same millisecond.
  const rows = db.prepare("select * from jobs order by created_at desc, rowid desc").all() as JobRow[];
  return rows.map(toJob);
}

export function claimJob(db: Db, id: string): boolean {
  // One conditional statement, so two processes can never both get the job.
  const { changes } = db
    .prepare(
      `update jobs set state = 'running', cancel_requested = 0, error = null, updated_at = ?
       where id = ? and state in ('queued', 'interrupted', 'failed', 'canceled')`,
    )
    .run(now(), id);
  return Number(changes) === 1;
}

export function setStage(db: Db, id: string, stage: StageName): void {
  db.prepare("update jobs set stage = ?, updated_at = ? where id = ?").run(stage, now(), id);
}

export function finishJob(db: Db, id: string, state: FinishedState, error?: string): void {
  const from = FROM[state];
  const { changes } = db
    .prepare(
      `update jobs set state = ?, error = ?, updated_at = ?
       where id = ? and state in (${from.map(() => "?").join(", ")})`,
    )
    .run(state, error ?? null, now(), id, ...from);
  if (Number(changes) === 1) return;
  const job = getJob(db, id);
  throw new Error(job ? `a job in state ${job.state} cannot become ${state}` : `there is no job "${id}"`);
}

// The line of a step that failed outside a run, such as a promote. The state stays as it is.
export function setJobError(db: Db, id: string, error: string | null): void {
  db.prepare("update jobs set error = ?, updated_at = ? where id = ?").run(error, now(), id);
}

export function requestCancel(db: Db, id: string): JobState {
  // One statement, so a worker cannot claim the job between a read and a write. Both cases below see the
  // state from before the update.
  db.prepare(
    `update jobs set
       state = case state when 'queued' then 'canceled' else state end,
       cancel_requested = case state when 'running' then 1 else cancel_requested end,
       updated_at = ?
     where id = ? and state in ('queued', 'running')`,
  ).run(now(), id);
  const job = getJob(db, id);
  if (!job) throw new Error(`there is no job "${id}"`);
  return job.state;
}

export function isCancelRequested(db: Db, id: string): boolean {
  return getJob(db, id)?.cancelRequested ?? false;
}

export function addEvent(db: Db, id: string, kind: string, data: unknown): void {
  db.prepare("insert into job_events (job_id, at, kind, data_json) values (?, ?, ?, ?)").run(
    id,
    now(),
    kind,
    JSON.stringify(data ?? null),
  );
}

// Only for a process that holds the runner lock: holding it proves that no worker is alive.
export function markInterrupted(db: Db): string[] {
  const rows = db
    .prepare("update jobs set state = 'interrupted', updated_at = ? where state = 'running' returning id")
    .all(now()) as { id: string }[];
  return rows.map((row) => row.id);
}

export class RunnerLockTaken extends Error {}

export function acquireRunnerLock(): { release(): void } {
  return acquireFileLock(
    RUNNER_LOCK_PATH,
    new RunnerLockTaken(
      `another job is running on this library (${RUNNER_LOCK_PATH} is locked). Wait until it ends, then run this again.`,
    ),
  );
}
