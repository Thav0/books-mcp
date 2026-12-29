// One job in a process of its own, so the memory of the model goes back to the system when it ends.
// It is started only through startWorker (start.ts), which reads the lines it prints and holds its stdin.
import { openAppDatabase, type Db } from "../db.ts";
import { acquireRunnerLock, claimJob, getJob, isCancelRequested, markInterrupted, RunnerLockTaken } from "./jobs.ts";
import { runJob } from "./runner.ts";
import type { WorkerLine } from "./start.ts";
import type { Progress } from "./types.ts";

const CANCEL_MS = 500;
// A repeated line goes out after this long without one, so a reader hears from a stage every second.
const QUIET_MS = 700;
const RATE_MS = 30_000;
// How long a worker whose parent is gone may still take to stop by itself.
const ORPHAN_EXIT_MS = 3000;

const say = (line: WorkerLine) => void process.stdout.write(`${JSON.stringify(line)}\n`);

// The progress lines of the stage that runs: one for each report, and the last one again when nothing
// came for a while.
function progressLines() {
  let last: Progress | null = null;
  let startedAt = 0;
  let saidAt = 0;
  let samples: { at: number; done: number }[] = [];

  // The time left, from the rate of the last 30 seconds. Early numbers would be guesses, so none is shown.
  function etaMs({ done, total }: Progress, now: number): number | null {
    const first = samples[0];
    if (!total || !first || (now - startedAt < 5000 && done / total < 0.03)) return null;
    const made = done - first.done;
    return made > 0 ? Math.round(((total - done) * (now - first.at)) / made) : null;
  }

  function send(progress: Progress): void {
    saidAt = performance.now();
    const elapsedMs = Math.round(saidAt - startedAt);
    say({ type: "progress", ...progress, elapsedMs, etaMs: etaMs(progress, saidAt), rssBytes: process.memoryUsage.rss() });
  }

  return {
    start(stage: Progress["stage"]): void {
      // Sent only if the stage stays quiet, as one that cannot count does.
      last = { stage, done: 0, total: null, unit: "" };
      startedAt = saidAt = performance.now();
      samples = [];
    },
    report(progress: Progress): void {
      const at = performance.now();
      // A download counts each file from zero, and a rate over two files would mean nothing.
      if (progress.unit !== last?.unit || progress.total !== last.total || progress.done < last.done) samples = [];
      samples.push({ at, done: progress.done });
      while (samples.length > 2 && at - samples[0]!.at > RATE_MS) samples.shift();
      last = progress;
      send(progress);
    },
    repeat(): void {
      if (last && performance.now() - saidAt >= QUIET_MS) send(last);
    },
    end(): void {
      last = null;
    },
  };
}

async function runClaimed(db: Db, jobId: string): Promise<number> {
  const abort = new AbortController();
  // The end of stdin means that the parent is gone, and a worker without one must not go on. Windows ends
  // the worker itself in that case, together with its parent, so this is for the other systems. A stage hears
  // the signal at its next step. For one that does not, the process ends anyway: every stage can be killed
  // at any point and resumed, and the next holder of the runner lock marks the job as interrupted.
  const orphaned = () => {
    abort.abort();
    setTimeout(() => process.exit(1), ORPHAN_EXIT_MS).unref();
  };
  process.stdin.on("end", orphaned).on("error", orphaned).resume();

  const progress = progressLines();
  const timers = [
    setInterval(() => {
      if (isCancelRequested(db, jobId)) abort.abort();
    }, CANCEL_MS),
    setInterval(() => progress.repeat(), 50),
  ];
  try {
    const { state, error, lastLines = [] } = await runJob(db, jobId, {
      signal: abort.signal,
      report: (report) => progress.report(report),
      onStage(stage, status) {
        if (status === "start") progress.start(stage);
        else progress.end();
        say({ type: "stage", stage, status });
      },
    });
    if (error !== undefined) say({ type: "error", message: error });
    for (const line of lastLines) say({ type: "log", message: `  ${line}` });
    say({ type: "done", state });
    return state === "review" ? 0 : 1;
  } finally {
    timers.forEach(clearInterval);
  }
}

async function main(jobId: string): Promise<number> {
  let lock: { release(): void };
  try {
    lock = acquireRunnerLock();
  } catch (error) {
    if (!(error instanceof RunnerLockTaken)) throw error;
    say({ type: "error", message: error.message });
    return 2;
  }
  const db = openAppDatabase();
  try {
    for (const id of markInterrupted(db)) {
      say({ type: "log", message: `job ${id} was left running and is now interrupted` });
    }
    if (!claimJob(db, jobId)) {
      const job = getJob(db, jobId);
      say({ type: "error", message: job ? `job ${jobId} is ${job.state} and cannot run` : `there is no job "${jobId}"` });
      return 1;
    }
    return await runClaimed(db, jobId);
  } finally {
    db.close();
    lock.release();
  }
}

if (process.argv[1] === import.meta.filename) {
  // The parent may be gone, and a line that nobody reads is no reason to crash.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  const code = await main(process.argv[2] ?? "");
  // The process ends here by itself, once its last line is out: an open stdin would keep it for as long as
  // the parent lives, and so would a download that a cancel left behind.
  process.stdout.write("", () => process.exit(code));
}
