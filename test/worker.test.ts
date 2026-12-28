// The worker process and the commands that start it: progress, a parent that dies, a cancel, the lock of
// the one runner, and `import`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { WorkerLine } from "../src/pipeline/start.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { openAppDatabase } = await import("../src/db.ts");
const { acquireRunnerLock, createJob, getJob, jobDir, listJobs } = await import("../src/pipeline/jobs.ts");
const { startWorker } = await import("../src/pipeline/start.ts");
const { runJobProcess, sections } = await import("./helpers/job-runs.ts");
const { cli, envOf, ROOT } = await import("./helpers/library-commands.ts");

const db = openAppDatabase();
after(async () => {
  db.close();
  await library.remove();
});

function drop(name: string, data: string): string {
  const folder = join(library.dir, "dropped");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), data);
  return join(folder, name);
}

function newJob(slug: string, chunks: number) {
  return createJob(db, {
    source: {
      slug,
      shelfId: "product",
      title: "Harbour Log",
      shortTitle: "Harbour",
      kind: "notes",
      localOnly: true,
      licenceNote: null,
    },
    shelf: null,
    originName: "Harbour Log.md",
    inputPath: drop(`${slug}.md`, sections(chunks)),
  });
}

// The worker as a parent starts it, with embedding slowed down and the time of every line.
function watch(jobId: string, delayMs: number, onLine: (line: WorkerLine) => void = () => {}) {
  const lines: { at: number; line: WorkerLine }[] = [];
  process.env.BOOKS_MCP_FAKE_EMBED_MS = String(delayMs);
  const worker = startWorker(jobId, (line) => {
    lines.push({ at: performance.now(), line });
    onLine(line);
  });
  delete process.env.BOOKS_MCP_FAKE_EMBED_MS;
  return { ...worker, lines };
}

// The lines from the start of the embed stage to its end, and the progress lines among them.
function embedLines(lines: { at: number; line: WorkerLine }[]) {
  const of = lines.filter(({ line }) => "stage" in line && line.stage === "embed");
  const gaps = of.slice(1).map(({ at }, i) => at - of[i]!.at);
  return { gaps, progress: of.flatMap(({ line }) => (line.type === "progress" ? [line] : [])) };
}

// Holding the runner lock proves that no worker is left.
const lockIsFree = () => {
  try {
    acquireRunnerLock().release();
    return true;
  } catch {
    return false;
  }
};

test("a progress line comes for every chunk and at least every second, with the time left after a while", async () => {
  const many = newJob("harbour-many", 24);
  const fast = watch(many.id, 125);
  assert.deepEqual(await fast.done, { code: 0, signal: null });
  const { progress, gaps } = embedLines(fast.lines);
  assert.deepEqual(
    [...new Set(progress.map((line) => line.done))],
    Array.from({ length: 24 }, (_, i) => i + 1),
  );
  assert.ok(Math.max(...gaps) <= 1500, String(gaps));
  assert.equal(progress[0]!.etaMs, null);
  assert.equal(typeof progress.at(-1)!.etaMs, "number");
  assert.ok(progress.at(-1)!.elapsedMs >= 2500);
  assert.deepEqual(fast.lines.at(-1)!.line, { type: "done", state: "review" });

  // A chunk that takes longer than a second: the last line is repeated while the worker waits for it.
  const slow = watch(newJob("harbour-slow", 2).id, 1800);
  assert.deepEqual(await slow.done, { code: 0, signal: null });
  const quiet = embedLines(slow.lines);
  assert.ok(Math.max(...quiet.gaps) <= 1500, String(quiet.gaps));
  assert.ok(quiet.progress.length > 2);
});

test("a worker whose parent is killed stops, and its job can be resumed", async (t) => {
  const job = newJob("harbour-orphan", 24);
  const parent = spawn(process.execPath, [join(ROOT, "src/cli.ts"), "jobs", "resume", job.id], {
    stdio: ["ignore", "pipe", "inherit"],
    env: envOf(library.dir, { BOOKS_MCP_FAKE_EMBED_MS: "400" }),
  });
  t.after(() => void parent.kill());
  const exited = once(parent, "exit");
  for await (const line of createInterface({ input: parent.stdout })) {
    if (/^embed: \d+\/24 chunks/.test(line)) break;
  }
  assert.equal(lockIsFree(), false);
  parent.kill("SIGKILL");
  await exited;

  // Embedding the rest takes about nine seconds, so a worker that goes on would still hold the lock.
  const deadline = performance.now() + 5000;
  while (!lockIsFree() && performance.now() < deadline) await sleep(50);
  assert.equal(lockIsFree(), true);
  // Windows ends a worker together with the parent that started it, so the worker cannot say anything and
  // its job still reads running. The next holder of the runner lock marks it, as after any killed worker.
  const expected = process.platform === "win32" ? ["running", "interrupted"] : ["interrupted"];
  assert.ok(expected.includes(getJob(db, job.id)!.state), getJob(db, job.id)!.state);
  const again = await runJobProcess(library.dir, job.id);
  assert.deepEqual(again.result, { state: "review" }, again.stderr);
});

test("a cancel from another process ends the job as canceled, and a resume ends it", async () => {
  const job = newJob("harbour-cancel", 24);
  let answer: string | undefined;
  const worker = watch(job.id, 250, (line) => {
    if (answer === undefined && line.type === "progress" && line.unit === "chunks") {
      answer = cli(library.dir, "jobs", "cancel", job.id).stdout;
    }
  });
  assert.deepEqual(await worker.done, { code: 1, signal: null });
  assert.match(answer!, new RegExp(`^job ${job.id}: running`));
  assert.deepEqual(worker.lines.at(-1)!.line, { type: "done", state: "canceled" });
  assert.equal(getJob(db, job.id)!.state, "canceled");
  assert.equal(getJob(db, job.id)!.error, null);
  assert.ok(embedLines(worker.lines).progress.at(-1)!.done < 24);
  for (const name of ["harbour-cancel.md", "harbour-cancel.jsonl"]) assert.ok(existsSync(join(jobDir(job.id), name)), name);

  const again = await runJobProcess(library.dir, job.id);
  assert.deepEqual(again.result, { state: "review" }, again.stderr);
  assert.deepEqual(again.stages.slice(0, 3), ["skip detect", "skip convert", "skip chunk"]);
});

test("a second worker leaves its job queued while the first one runs", async () => {
  const first = newJob("harbour-first", 10);
  const second = newJob("harbour-second", 2);
  let started = () => {};
  const firstLine = new Promise<void>((resolve) => (started = resolve));
  const worker = watch(first.id, 200, () => started());
  await firstLine;

  const other = await runJobProcess(library.dir, second.id);
  assert.equal(other.status, 2, other.stderr);
  assert.equal(other.lines.length, 1);
  assert.match(other.result === undefined && other.lines[0]!.type === "error" ? other.lines[0].message : "", /^another job is running/);
  assert.equal(getJob(db, second.id)!.state, "queued");

  assert.deepEqual(await worker.done, { code: 0, signal: null });
  const resumed = cli(library.dir, "jobs", "resume", second.id);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(getJob(db, second.id)!.state, "review");
});

test("import runs a file to review and prints its stages, and refuses what it cannot start", () => {
  const file = drop("Night Watch (v2).md", sections(3));
  const result = cli(library.dir, "import", file, "--shelf", "night-watch");
  assert.equal(result.status, 0, result.stderr);
  const id = /^job (\S+)$/m.exec(result.stdout)![1]!;
  const lines = result.stdout.trimEnd().split("\n");
  for (const stage of ["detect", "convert", "chunk", "embed", "index"]) {
    assert.ok(lines.includes(`${stage}: started`) && lines.includes(`${stage}: done`), result.stdout);
  }
  assert.match(result.stdout, /^embed: \d\/3 chunks, \d+%, \d+ s elapsed/m);
  assert.match(lines.at(-1)!, new RegExp(`^job ${id} waits for review\\. Make it live with: node src/cli.ts promote ${id}\\.`));
  assert.doesNotMatch(result.stdout, /blue ledger/);
  assert.equal(lockIsFree(), true);

  const job = getJob(db, id)!;
  assert.deepEqual(job.source, {
    slug: "night-watch-v2",
    shelfId: "night-watch",
    title: "Night Watch V2",
    shortTitle: "Night Watch V2",
    kind: "book",
    localOnly: false,
    licenceNote: null,
  });
  assert.deepEqual(job.shelf, {
    id: "night-watch",
    toolName: "search_night_watch_knowledge",
    title: "night-watch",
    description: "Search the sources on the night-watch shelf.",
    guarded: false,
  });
  assert.equal(job.inputPath, file);

  const count = listJobs(db).length;
  const refused: [string[], RegExp][] = [
    [[join(library.dir, "no-such-file.md"), "--shelf", "product"], /^there is no file at /],
    [[file], /^import needs a shelf/],
    [[file, "--shelf", "product"], new RegExp(`^job ${id} already imports "night-watch-v2" and is review`)],
  ];
  for (const [args, message] of refused) {
    const run = cli(library.dir, "import", ...args);
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, message);
    assert.equal(run.stderr.trimEnd().split("\n").length, 1, run.stderr);
  }
  assert.equal(listJobs(db).length, count);

  const done = cli(library.dir, "jobs", "resume", id);
  assert.equal(done.status, 1, done.stdout);
  assert.match(done.stderr, new RegExp(`^job ${id} is review, and only `));

  // A shelf of the live catalog needs no new row, and a job that fails says why.
  const broken = cli(library.dir, "import", drop("broken.md", "lamp\0oil"), "--shelf", "product", "--title", "Broken Lamp");
  assert.equal(broken.status, 1, broken.stdout);
  assert.match(broken.stderr, /^this file cannot be read/);
  const failed = listJobs(db)[0]!;
  assert.deepEqual([failed.state, failed.shelf, failed.source.title], ["failed", null, "Broken Lamp"]);
});
