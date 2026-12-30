// What the event stream of the app server does to the screen: it keeps the jobs that it told about, says which
// lists to ask again, and is opened again when it ends.
import type { EvalEventData, JobView } from "../../../src/app/contract.ts";
import { createKeyedStore } from "./keyed-store.ts";
import { createEventParser, type ServerEvent } from "./sse.ts";

const LOG_LINES = 200;
const WAITS = [1000, 2000, 5000];

export function createLive(refresh: (prefix?: string) => unknown) {
  const jobs = createKeyedStore<JobView>();
  const logs = createKeyedStore<string[]>();
  const active = createKeyedStore<JobView>(); // under "active": the job that runs now
  const evals = createKeyedStore<EvalEventData>(); // under "eval": the last one
  let changeId: string | null = null;
  let lost = false;

  function findActive() {
    const running = jobs.keys().map((id) => jobs.get(id)!).find((job) => job.state === "running");
    if (running) active.set("active", running);
    else active.remove("active");
  }

  function onJob(job: JobView) {
    const known = jobs.get(job.id);
    jobs.set(job.id, job);
    findActive();
    if (known && known.state === job.state && known.stage === job.stage) return;
    if (job.state === "done" || job.state === "discarded") {
      refresh();
    } else {
      refresh("/api/jobs");
      refresh("/api/library");
    }
  }

  return {
    jobs,
    logs,
    active,
    evals,
    // The stream ended or failed, so events can be missing from here on.
    lost() {
      lost = true;
    },
    handle({ type, data }: ServerEvent) {
      if (type === "hello") {
        changeId = (data as { changeId: string }).changeId;
        if (!lost) return;
        lost = false;
        // A job that ended in the gap is never told about again. The server sends the ones that still run.
        for (const id of jobs.keys()) jobs.remove(id);
        findActive();
        refresh();
      } else if (type === "library") {
        const next = (data as { changeId: string }).changeId;
        if (next === changeId) return;
        changeId = next;
        refresh();
      } else if (type === "job") {
        onJob(data as JobView);
      } else if (type === "job-log") {
        const { id, line } = data as { id: string; line: string };
        logs.set(id, [...(logs.get(id) ?? []), line].slice(-LOG_LINES));
      } else if (type === "eval") {
        const run = data as EvalEventData;
        evals.set("eval", run);
        if (run.state !== "running") refresh();
      }
    },
  };
}

// Reads the stream for as long as the tab lives: after an end or a failure it waits 1, 2 and then 5 seconds.
export async function followStream(options: {
  open(signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  wait(ms: number): Promise<void>;
  onEvent(event: ServerEvent): void;
  onUp(): void; // the server said hello
  onDown(): void;
  signal: AbortSignal;
}): Promise<void> {
  const { signal } = options;
  let tries = 0;
  while (!signal.aborted) {
    try {
      const reader = (await options.open(signal)).getReader();
      const decoder = new TextDecoder();
      const feed = createEventParser((event) => {
        if (event.type === "hello") {
          tries = 0;
          options.onUp();
        }
        options.onEvent(event);
      });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        feed(decoder.decode(value, { stream: true }));
      }
    } catch {
      // A stream that fails and a stream that ends are opened again in the same way.
    }
    if (signal.aborted) return;
    options.onDown();
    await options.wait(WAITS[Math.min(tries++, WAITS.length - 1)]!);
  }
}
