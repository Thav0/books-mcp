// The jobs of the app: one worker at a time, in the order in which the jobs were made, and an event for every
// change of a job. The store says what a job is. This file adds only what the store cannot say: which job
// waits, and what the worker of this start said last.
import { markDeadJobs, RESUMABLE } from "../pipeline/import.ts";
import { getJob, listJobs, requestCancel } from "../pipeline/jobs.ts";
import { liveJobIds, reconcileJobs } from "../pipeline/promote.ts";
import { STAGES } from "../pipeline/runner.ts";
import { startWorker, type WorkerLine } from "../pipeline/start.ts";
import type { Job } from "../pipeline/types.ts";
import type { AppContext } from "./context.ts";
import type { JobState } from "./contract/common.ts";
import type { JobProgress, JobStageView, JobView } from "./contract/jobs.ts";

const LOG_LINES = 200;
const RETRY_MS = 5000;
const THROTTLE_MS = 100;
// A job in one of these states asks for nothing more, so a tab that connects later does not need it.
const ENDED: JobState[] = ["done", "failed", "canceled", "discarded"];

type Running = {
  id: string;
  stages: JobStageView[];
  progress: JobProgress | null;
  view: JobView | null; // as published last, so a progress line reads nothing from the disk
  cancelAsked: boolean;
};
// What every view of one moment shares, so a list opens the index once.
type Now = { live: Set<string>; order: string[] };

const waitingStages = (): JobStageView[] => STAGES.map(({ name }) => ({ name, status: "waiting" }));

// A failure here has nobody to answer to, and it must not end the app.
function quietly(work: () => void): void {
  try {
    work();
  } catch (error) {
    console.error(`jobs: ${(error as Error).message}`);
  }
}

export function createJobQueue(ctx: AppContext) {
  const db = ctx.appDb;
  const waiting = new Set<string>();
  const logs = new Map<string, string[]>();
  let run: Running | null = null;
  let retry: NodeJS.Timeout | null = null;

  // The ids of the jobs that wait, the next one first. The store lists the newest first.
  const order = () =>
    waiting.size
      ? listJobs(db)
          .reverse()
          .flatMap((job) => (waiting.has(job.id) ? [job.id] : []))
      : [];
  const now = (): Now => ({ live: liveJobIds(), order: order() });

  // The stage statuses of a job that no worker of this start runs. A later event of a stage replaces an
  // earlier one, so a resumed job shows what its last run did.
  function storedStages(job: Job): JobStageView[] {
    const stages = waitingStages();
    const events = db.prepare("select kind, data_json from job_events where job_id = ? order by rowid").all(job.id) as {
      kind: string;
      data_json: string;
    }[];
    const statusOf: Record<string, JobStageView["status"]> = {
      // A stage that started and never ended runs only while its job does.
      start: job.state === "running" ? "running" : "waiting",
      skip: "skipped",
      done: "done",
      failed: "failed",
    };
    for (const { kind, data_json } of events) {
      const name = (JSON.parse(data_json) as { stage?: string } | null)?.stage;
      const stage = stages.find((other) => other.name === name);
      const status = statusOf[kind];
      if (stage && status) stage.status = status;
    }
    return stages;
  }

  function view(job: Job, { live, order }: Now = now()): JobView {
    const running = run?.id === job.id ? run : null;
    const at = order.indexOf(job.id);
    const queuePosition = running ? 0 : at >= 0 ? at + 1 : null;
    // A resumed job keeps its old state in the store until a worker claims it, but it does wait.
    const waits = at >= 0;
    return {
      id: job.id,
      slug: job.slug,
      shelfId: job.shelfId,
      title: job.source.title,
      originName: job.originName,
      state: waits ? "queued" : job.state,
      stage: job.stage,
      error: waits ? null : job.error,
      isLive: live.has(job.id),
      converter: job.settings.converter ?? null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      queuePosition,
      stages: running ? running.stages : storedStages(job),
      progress: running ? running.progress : null,
    };
  }

  function send(data: JobView, throttleMs = 0): void {
    const key = `job:${data.id}`;
    ctx.events.publish({ type: "job", key, data }, { sticky: true, throttleMs });
    if (data.queuePosition === null && ENDED.includes(data.state)) ctx.events.drop(key);
  }

  function publish(id: string, moment?: Now): void {
    const job = getJob(db, id);
    if (!job) return;
    const data = view(job, moment);
    if (run?.id === id) run.view = data;
    send(data);
  }

  // The positions move when the queue moves.
  function publishWaiting(): void {
    const moment = now();
    for (const id of moment.order) publish(id, moment);
  }

  function addLine(id: string, line: string): void {
    const lines = logs.get(id) ?? [];
    lines.push(line);
    if (lines.length > LOG_LINES) lines.shift();
    logs.set(id, lines);
    ctx.events.publish({ type: "job-log", data: { id, line } });
  }

  function heard(line: WorkerLine): void {
    const current = run!;
    if (line.type === "log" || line.type === "error") {
      addLine(current.id, line.message);
    } else if (line.type === "progress") {
      const { type, message = null, ...rest } = line;
      current.progress = { ...rest, message };
      current.view = { ...current.view!, progress: current.progress };
      send(current.view, THROTTLE_MS);
    } else if (line.type === "stage") {
      const status = line.status === "start" ? "running" : line.status === "skip" ? "skipped" : "done";
      current.stages = current.stages.map((stage) => (stage.name === line.stage ? { name: stage.name, status } : stage));
      if (line.status === "start") current.progress = null;
      // A claim forgets a cancel that came before it, and by now the worker holds the job.
      if (current.cancelAsked) requestCancel(db, current.id);
      // Not throttled, so a stage that takes no time is still seen as running and then done.
      publish(current.id);
    }
  }

  function ended(code: number | null): void {
    const { id, cancelAsked } = run!;
    run = null;
    // Code 2: a worker of the command line holds the runner lock, and this job was not touched.
    if (code === 2 && !cancelAsked) {
      waiting.add(id);
      retry = setTimeout(() => {
        retry = null;
        quietly(startNext);
      }, RETRY_MS);
      retry.unref();
      publishWaiting();
      return;
    }
    // A worker that was killed left its job as running.
    markDeadJobs(db);
    publish(id);
    startNext();
    publishWaiting();
  }

  function startNext(): void {
    if (run || retry) return;
    const [id] = order();
    if (id === undefined) return;
    waiting.delete(id);
    const job = getJob(db, id);
    // The command line may have run it or thrown it away while it waited.
    if (!job || !RESUMABLE.includes(job.state)) {
      publish(id);
      return startNext();
    }
    run = { id, stages: waitingStages(), progress: null, view: null, cancelAsked: false };
    const { done } = startWorker(id, (line) => quietly(() => heard(line)));
    void done.then(
      ({ code }) => quietly(() => ended(code)),
      () => quietly(() => ended(null)),
    );
    publish(id);
  }

  function add(id: string): void {
    if (run?.id !== id) waiting.add(id);
    startNext();
    publishWaiting();
  }

  return {
    add,
    view,
    views: (jobs: Job[]): JobView[] => {
      const moment = now();
      return jobs.map((job) => view(job, moment));
    },
    publish,
    logOf: (id: string): string[] => logs.get(id) ?? [],
    isRunning: (id: string): boolean => run?.id === id,
    // While a worker of this queue runs, no job can be dead, and a look at the runner lock could take it
    // from a worker that is just starting.
    markDead(): void {
      if (!run) markDeadJobs(db);
    },
    cancel(id: string): void {
      waiting.delete(id);
      if (run?.id === id) run.cancelAsked = true;
      requestCancel(db, id);
      publish(id);
      publishWaiting();
    },
    // For a job that was discarded: it must not start, and its lines are not needed.
    forget(id: string): void {
      waiting.delete(id);
      logs.delete(id);
    },
    // At the start of the app: a worker that was cut off is seen for what it is, and every job that waits goes on.
    start(): void {
      quietly(() => {
        // createApp is also called with a stand-in database that holds no table, and it starts nothing then.
        const store = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'jobs'").get();
        if (!store || !listJobs(db).length) return;
        markDeadJobs(db);
        reconcileJobs(db);
        for (const job of listJobs(db)) if (job.state === "queued") waiting.add(job.id);
        startNext();
        publishWaiting();
      });
    },
  };
}
