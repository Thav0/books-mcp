// The work that would make the app process large runs in a child process that ends: what opens a dropped file,
// and a search that needs the embedding model. This is the parent side: it starts the child, hands it the
// input and reads its one answer.
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { ConverterFailed } from "../convert/types.ts";
import { ApiFailure } from "./context.ts";
import type { UploadView } from "./contract/uploads.ts";

export type TaskName = "inspect" | "dry-run" | "search";

// What the `inspect` task says about a dropped file.
export type Inspected = Pick<UploadView, "type" | "pdf" | "refused" | "converters">;

export type TaskAnswer =
  | { ok: true; value: unknown }
  | {
      ok: false;
      refused: boolean;
      message: string;
      lines?: string[];
      failure?: { status: number; code: string; detail?: string[] }; // a refusal that the task made as the API makes it
    };

const TASK_PROCESS = join(import.meta.dirname, "task-process.ts");

// A converter can start a program of its own, such as Marker, so the child and all that it started end
// together. Outside Windows that works because the child leads a process group of its own.
export function endTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is gone already.
  }
}

function answerOf(printed: string): TaskAnswer | null {
  try {
    return JSON.parse(printed.trimEnd().split("\n").at(-1)!) as TaskAnswer;
  } catch {
    return null;
  }
}

export function runTask<T>(name: TaskName, input: unknown, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // Standard input stays open while this process lives, so its end tells the child that it is alone.
    const child = spawn(process.execPath, [TASK_PROCESS, name], {
      stdio: ["pipe", "pipe", "ignore"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const end = () => {
      if (child.pid !== undefined) endTree(child.pid);
    };
    signal?.addEventListener("abort", end, { once: true });
    let printed = "";
    child.stdout.setEncoding("utf8").on("data", (text) => (printed += text));
    // A child that ended early breaks the pipe, and the "close" below says what happened.
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify(input)}\n`);
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", end);
      if (signal?.aborted) return reject(signal.reason);
      const answer = answerOf(printed);
      if (!answer) return reject(new Error(`the ${name} task ended without an answer (exit code ${code})`));
      if (answer.ok) return resolve(answer.value as T);
      if (answer.failure) {
        const { status, code: failed, detail } = answer.failure;
        return reject(new ApiFailure(status, failed, answer.message, detail));
      }
      if (answer.refused) return reject(new ApiFailure(422, "refused", answer.message));
      reject(answer.lines ? new ConverterFailed(answer.message, answer.lines) : new Error(answer.message));
    });
  });
}
