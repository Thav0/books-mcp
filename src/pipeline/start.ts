// The parent side of the worker: it starts one and reads the lines that it prints.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { StageStatus } from "./runner.ts";
import type { JobState, StageName } from "./types.ts";

const WORKER = join(import.meta.dirname, "worker.ts");

export type WorkerLine =
  | { type: "stage"; stage: StageName; status: StageStatus }
  | {
      type: "progress";
      stage: StageName;
      done: number;
      total: number | null;
      unit: string;
      message?: string;
      elapsedMs: number;
      etaMs: number | null;
      rssBytes: number; // the memory of the worker
    }
  | { type: "log"; message: string }
  | { type: "done"; state: JobState }
  | { type: "error"; message: string };

// A package that prints by itself must not break the reader, so any other line is a log line.
function toLine(text: string): WorkerLine {
  try {
    return JSON.parse(text) as WorkerLine;
  } catch {
    return { type: "log", message: text };
  }
}

export function startWorker(
  jobId: string,
  onLine: (line: WorkerLine) => void,
): { pid: number; done: Promise<{ code: number | null; signal: string | null }> } {
  // The pipe on standard input stays open for as long as this process lives, and its end stops the worker.
  const child = spawn(process.execPath, [WORKER, jobId], { stdio: ["pipe", "pipe", "inherit"] });
  createInterface({ input: child.stdout }).on("line", (text) => onLine(toLine(text)));
  const done = once(child, "close").then(([code, signal]) => ({
    code: code as number | null,
    signal: signal as string | null,
  }));
  return { pid: child.pid!, done };
}
