// Runs one command of the command line in a child process that ends, and gives what it printed. The app uses
// it for work that may load a model or hold the writer lock, so the app itself stays small and a crash of
// that work cannot end the app.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";

const CLI = join(import.meta.dirname, "..", "cli.ts");

export type CliRun = { code: number | null; stdout: string[]; stderr: string[] };

export async function runCli(args: string[], onLine?: (line: string) => void): Promise<CliRun> {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const stdout: string[] = [];
  const stderr: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    stdout.push(line);
    onLine?.(line);
  });
  createInterface({ input: child.stderr }).on("line", (line) => stderr.push(line));
  const [code] = (await once(child, "close")) as [number | null];
  return { code, stdout, stderr };
}
