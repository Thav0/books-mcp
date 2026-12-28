// Runs a job through the real worker, starts test/helpers/job-process.ts for a claim or a lock, and writes
// the invented text that the jobs import.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import type { WorkerLine } from "../../src/pipeline/start.ts";
import { envOf, ROOT } from "./library-commands.ts";

const JOB_PROCESS = join(import.meta.dirname, "job-process.ts");
const WORKER = join(ROOT, "src/pipeline/worker.ts");

type Line = { claimed?: boolean };

const parse = (line: string) => JSON.parse(line) as Line;

// One chunk for each section.
export const sections = (count: number) =>
  `# Harbour Log\n\n${Array.from(
    { length: count },
    (_, i) => `## Watch ${i + 1}\n\nThe keeper of watch ${i + 1} writes the lamp oil and the tide into the blue ledger.`,
  ).join("\n\n")}\n`;

// One whole run of a job. The worker may be killed, so its status and signal come back too.
export async function runJobProcess(library: string, jobId: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [WORKER, jobId], { env: envOf(library, env) });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
  // Standard input stays open, because its end tells a worker that its parent is gone.
  const [status, signal] = (await once(child, "close")) as [number | null, string | null];
  const lines = stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as WorkerLine);
  const error = lines.flatMap((line) => (line.type === "error" ? [line.message] : []))[0];
  const end = lines.flatMap((line) => (line.type === "done" ? [line.state] : []))[0];
  return {
    status,
    signal,
    stderr,
    lines,
    interrupted: lines.flatMap((line) => (line.type === "log" ? (/^job (\S+) was left running/.exec(line.message)?.[1] ?? []) : [])),
    stages: lines.flatMap((line) => (line.type === "stage" ? [`${line.status} ${line.stage}`] : [])),
    // How many chunks were done at each progress line of the embed stage.
    embedded: lines.flatMap((line) => (line.type === "progress" && line.unit === "chunks" ? [line.done] : [])),
    result: end && { state: end, ...(error === undefined ? {} : { error }) },
  };
}

// A process that stays, once it said that it is ready.
export async function startJobProcess(t: TestContext, library: string, ...args: string[]) {
  const child = spawn(process.execPath, [JOB_PROCESS, ...args], {
    stdio: ["pipe", "pipe", "inherit"],
    env: envOf(library),
  });
  const exited = once(child, "exit");
  t.after(() => void child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const line = await lines.next();
    assert.ok(!line.done, "the second process ended early");
    return parse(line.value);
  };
  await next();
  return { child, exited, next };
}
