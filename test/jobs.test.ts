// The job store: what a job row holds, how its state may change, and the lock of the one runner.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Shelf, Source } from "../src/catalog.ts";
import type { JobState } from "../src/pipeline/types.ts";
import { makeTempLibrary, writeFixtureFiles } from "./fixtures/library.ts";

const library = await makeTempLibrary();
await writeFixtureFiles(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { openAppDatabase } = await import("../src/db.ts");
const jobs = await import("../src/pipeline/jobs.ts");
const { startJobProcess } = await import("./helpers/job-runs.ts");

const db = openAppDatabase();
after(async () => {
  db.close();
  await library.remove();
});

const SOURCE: Source = {
  slug: "harbour-log",
  shelfId: "product",
  title: "Harbour Log",
  shortTitle: "Harbour",
  kind: "notes",
  localOnly: true,
  licenceNote: null,
};

const newJob = () =>
  jobs.createJob(db, {
    source: SOURCE,
    shelf: null,
    originName: "Harbour Log.md",
    inputPath: join(library.dir, "Harbour Log.md"),
  });

const stateOf = (id: string) => jobs.getJob(db, id)!.state;

test("a job gives back what went in, newest first", () => {
  const shelf: Omit<Shelf, "position"> = {
    id: "harbour",
    toolName: "search_harbour_knowledge",
    title: "Harbour",
    description: "Invented harbour notes",
    guarded: false,
  };
  const source: Source = { ...SOURCE, shelfId: "harbour", licenceNote: "invented text" };
  const inputPath = join(library.dir, "dropped.md");
  const first = jobs.createJob(db, { source, shelf, originName: "../Harbour Log.md", inputPath });

  const { id, createdAt, updatedAt, ...rest } = first;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(createdAt, updatedAt);
  assert.deepEqual(rest, {
    slug: "harbour-log",
    shelfId: "harbour",
    originName: "../Harbour Log.md",
    inputPath,
    state: "queued",
    stage: null,
    error: null,
    source,
    shelf,
    settings: {},
    cancelRequested: false,
  });
  assert.deepEqual(jobs.getJob(db, id), first);
  assert.equal(jobs.getJob(db, "no-such-job"), undefined);
  // A new job has no folder until it runs.
  assert.equal(existsSync(jobs.jobDir(id)), false);

  const second = newJob();
  assert.equal(second.shelf, null);
  assert.deepEqual(
    jobs.listJobs(db).map((job) => job.id),
    [second.id, id],
  );

  jobs.setStage(db, id, "convert");
  assert.equal(jobs.getJob(db, id)!.stage, "convert");

  assert.throws(
    () => jobs.createJob(db, { source: { ...SOURCE, slug: "../Harbour" }, shelf: null, originName: "x", inputPath }),
    /a slug holds only lowercase letters, digits and hyphens/,
  );
  assert.throws(
    () => jobs.createJob(db, { source: { ...SOURCE, slug: "original" }, shelf: null, originName: "x", inputPath }),
    /the copy of the dropped file has that name/,
  );
  assert.equal(jobs.listJobs(db).length, 2);
});

test("two processes that claim one job at the same moment: one wins", async (t) => {
  const job = newJob();
  const racers = await Promise.all([
    startJobProcess(t, library.dir, "claim", job.id),
    startJobProcess(t, library.dir, "claim", job.id),
  ]);
  for (const racer of racers) racer.child.stdin.end("go\n");
  const claimed = await Promise.all(racers.map(async (racer) => (await racer.next()).claimed));
  assert.deepEqual(claimed.sort(), [false, true]);
  await Promise.all(racers.map((racer) => racer.exited));
  assert.equal(stateOf(job.id), "running");
});

test("one process has the runner lock, and it is free right after that process is killed", async (t) => {
  const holder = await startJobProcess(t, library.dir, "lock");
  assert.throws(() => jobs.acquireRunnerLock(), jobs.RunnerLockTaken);

  holder.child.kill("SIGKILL");
  await holder.exited;
  const killed = performance.now();
  let lock: { release(): void } | undefined;
  while (!lock) {
    try {
      lock = jobs.acquireRunnerLock();
    } catch (error) {
      if (!(error instanceof jobs.RunnerLockTaken) || performance.now() - killed > 1000) throw error;
    }
  }
  assert.throws(() => jobs.acquireRunnerLock(), jobs.RunnerLockTaken);
  lock.release();
  jobs.acquireRunnerLock().release();
});

test("markInterrupted turns every running job into interrupted and nothing else", () => {
  jobs.markInterrupted(db);
  const [queued, running, review] = [newJob(), newJob(), newJob()];
  jobs.claimJob(db, running.id);
  jobs.claimJob(db, review.id);
  jobs.finishJob(db, review.id, "review");

  assert.deepEqual(jobs.markInterrupted(db), [running.id]);
  assert.deepEqual([queued, running, review].map((job) => stateOf(job.id)), ["queued", "interrupted", "review"]);
  assert.deepEqual(jobs.markInterrupted(db), []);
});

test("a state changes only along the allowed steps", () => {
  const { id } = newJob();
  const refuses = (state: Parameters<typeof jobs.finishJob>[2], from: JobState) => {
    assert.throws(() => jobs.finishJob(db, id, state), new RegExp(`state ${from} cannot become ${state}`));
    assert.equal(stateOf(id), from);
  };

  refuses("review", "queued");
  assert.equal(jobs.claimJob(db, id), true);
  assert.equal(jobs.claimJob(db, id), false);
  refuses("done", "running");
  refuses("discarded", "running");

  jobs.finishJob(db, id, "failed", "the lamp broke");
  assert.equal(jobs.getJob(db, id)!.error, "the lamp broke");
  // A job that did not end well can run again, and its old error goes.
  assert.equal(jobs.claimJob(db, id), true);
  assert.equal(jobs.getJob(db, id)!.error, null);
  jobs.finishJob(db, id, "canceled");
  assert.equal(jobs.claimJob(db, id), true);
  jobs.finishJob(db, id, "interrupted");
  assert.equal(jobs.claimJob(db, id), true);
  jobs.finishJob(db, id, "review");
  assert.equal(jobs.claimJob(db, id), false);
  // A promote that failed leaves its line on the job, and the job waits on.
  jobs.setJobError(db, id, "the backup failed");
  assert.equal(jobs.getJob(db, id)!.error, "the backup failed");
  assert.equal(stateOf(id), "review");
  jobs.finishJob(db, id, "done");
  assert.equal(jobs.getJob(db, id)!.error, null);
  assert.equal(jobs.claimJob(db, id), false);
  refuses("review", "done");
  // A promote that ends twice is harmless. Whether a done job is live is asked where it is discarded.
  jobs.finishJob(db, id, "done");
  jobs.finishJob(db, id, "discarded");
  refuses("done", "discarded");

  for (const end of ["review", "failed", "canceled", "interrupted"] as const) {
    const job = newJob();
    jobs.claimJob(db, job.id);
    jobs.finishJob(db, job.id, end);
    jobs.finishJob(db, job.id, "discarded");
    assert.equal(jobs.claimJob(db, job.id), false);
  }
  assert.throws(() => jobs.finishJob(db, "no-such-job", "failed"), /there is no job "no-such-job"/);
});

test("a cancel ends a queued job at once and only flags a running one", () => {
  const queued = newJob();
  assert.equal(jobs.requestCancel(db, queued.id), "canceled");
  assert.equal(jobs.isCancelRequested(db, queued.id), false);
  assert.equal(stateOf(queued.id), "canceled");

  const running = newJob();
  jobs.claimJob(db, running.id);
  assert.equal(jobs.requestCancel(db, running.id), "running");
  assert.equal(jobs.isCancelRequested(db, running.id), true);
  assert.equal(jobs.getJob(db, running.id)!.cancelRequested, true);
  jobs.finishJob(db, running.id, "canceled");
  // The flag belongs to the run that was canceled, not to the next one.
  jobs.claimJob(db, running.id);
  assert.equal(jobs.isCancelRequested(db, running.id), false);

  jobs.finishJob(db, running.id, "review");
  assert.equal(jobs.requestCancel(db, running.id), "review");
  assert.equal(jobs.isCancelRequested(db, running.id), false);
  assert.throws(() => jobs.requestCancel(db, "no-such-job"), /there is no job/);
});
