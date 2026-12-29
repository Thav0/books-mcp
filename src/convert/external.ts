// Programs that the owner may have installed. Nothing here runs through a shell: every start takes the
// program and its arguments as a list.
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { epubToMarkdown } from "../ingest/epub-to-md.ts";
import { cleanPdfMarkdown } from "./pdf.ts";
import { ConverterFailed, type Availability, type ConvertInput, type Converter } from "./types.ts";

export type ToolName = "marker" | "pandoc" | "whisper";

const run = promisify(execFile);

const TOOLS: Record<ToolName, { label: string; program: string }> = {
  marker: { label: "Marker", program: "marker_single" },
  pandoc: { label: "Pandoc", program: "pandoc" },
  whisper: { label: "Whisper", program: "whisper-cli" },
};

// Windows keeps a file busy for a moment after a program that used it has ended.
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };

// The program and its first arguments. The variable, a JSON list of strings, names a program that is not
// on the search path.
export function toolCommand(name: ToolName): string[] {
  try {
    const set: unknown = JSON.parse(process.env[`BOOKS_MCP_TOOL_${name.toUpperCase()}`] ?? "");
    if (Array.isArray(set) && set.length > 0 && set.every((part): part is string => typeof part === "string")) return set;
  } catch {
    // The variable is not set or is not JSON, so the usual name is used.
  }
  return [TOOLS[name].program];
}

async function askTool(name: ToolName, [program, ...args]: string[]): Promise<Availability> {
  let printed: string;
  try {
    const { stdout, stderr } = await run(program!, [...args, "--version"], { timeout: 10_000, killSignal: "SIGKILL" });
    printed = `${stdout}\n${stderr}`;
  } catch (error) {
    const failed = error as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string };
    // A code that is a word means that the program never started. A number, or none, means that it ran.
    if (typeof failed.code === "string") return { ok: false, reason: `${TOOLS[name].label} is not installed` };
    // The time limit ended it, so it never answered and a conversion with it would hang too.
    if (failed.killed) return { ok: false, reason: `${TOOLS[name].label} did not answer` };
    printed = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
  }
  // Two numbers are a version too: pandoc prints "pandoc 3.11".
  return { ok: true, version: /\d+(?:\.\d+)+/.exec(printed)?.[0] ?? null };
}

// Asking a program takes seconds, and the app asks for every dropped file, so an answer is kept for a minute.
// The command is part of the key, so another program under the same name is asked again.
const ANSWER_MS = 60_000;
const answers = new Map<string, { at: number; answer: Promise<Availability> }>();

export function detectTool(name: ToolName): Promise<Availability> {
  const command = toolCommand(name);
  const key = JSON.stringify([name, ...command]);
  const kept = answers.get(key);
  if (kept && performance.now() - kept.at < ANSWER_MS) return kept.answer;
  const answer = askTool(name, command);
  answers.set(key, { at: performance.now(), answer });
  return answer;
}

export function externalTools(): Promise<{ id: string; label: string; availability: Availability }[]> {
  const names = Object.keys(TOOLS) as ToolName[];
  return Promise.all(names.map(async (id) => ({ id, label: TOOLS[id].label, availability: await detectTool(id) })));
}

export const pandocConverter: Converter = {
  id: "pandoc",
  label: "EPUB through pandoc",
  types: ["epub"],
  external: true,
  available: () => detectTool("pandoc"),
  convert: async (input) => {
    input.signal.throwIfAborted();
    try {
      return await epubToMarkdown(input.file, input.workDir, undefined, input.signal, toolCommand("pandoc"));
    } catch (error) {
      input.signal.throwIfAborted();
      const { syscall, stderr } = error as NodeJS.ErrnoException & { stderr?: string };
      if (syscall?.startsWith("spawn")) throw new ConverterFailed("Pandoc is not installed");
      // The words of the error hold full paths, so the message is a plain sentence.
      throw new ConverterFailed("pandoc could not read this EPUB", stderr?.trim().split("\n").slice(-20));
    } finally {
      await rm(resolve(input.workDir, `${basename(input.file, ".epub")}.fixed.epub`), REMOVE);
    }
  },
};

// Ends a program after a cancel. On Windows a program such as Marker is a small launcher that starts the
// program that does the work, and ending the launcher alone would leave that one running, so everything
// that the launcher started goes with it.
function endProgram(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  }
  // SIGKILL, because a cancel must leave nothing running, and the program has nothing to save.
  child.kill("SIGKILL");
}

// Runs a program to its end and keeps the last 20 lines that it printed on either stream.
function runProgram(program: string, args: string[], signal: AbortSignal): Promise<{ end: number | string; lastLines: string[] }> {
  return new Promise((done, failed) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const end = () => endProgram(child);
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
    const lastLines: string[] = [];
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (line) => {
        lastLines.push(line);
        if (lastLines.length > 20) lastLines.shift();
      });
    }
    let error: Error | undefined;
    child.on("error", (reason) => (error = reason));
    // "close" comes last, after an error too, so the program is gone when this settles.
    child.on("close", (code, killedBy) => {
      signal.removeEventListener("abort", end);
      if (error) failed(error);
      // A program that was ended after a cancel did not fail: the cancel is what is passed on.
      else if (signal.aborted) failed(signal.reason);
      else done({ end: code ?? killedBy!, lastLines });
    });
  });
}

async function runMarker(input: ConvertInput, output: string): Promise<string> {
  const [program, ...first] = toolCommand("marker");
  const args = [...first, input.file, "--output_dir", output, "--output_format", "markdown"];
  const { end, lastLines } = await runProgram(program!, args, input.signal).catch((error: NodeJS.ErrnoException) => {
    input.signal.throwIfAborted();
    throw new ConverterFailed(error.code === "ENOENT" ? "Marker is not installed" : `Marker cannot be started (${error.code})`);
  });
  if (end !== 0) {
    const how = typeof end === "number" ? `exit code ${end}` : `signal ${end}`;
    throw new ConverterFailed(`Marker stopped with an error (${how})`, lastLines);
  }
  const written = (await readdir(output, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  if (!written[0]) throw new ConverterFailed("Marker wrote no Markdown", lastLines);
  return cleanPdfMarkdown(await readFile(written[0], "utf8"));
}

export const markerConverter: Converter = {
  id: "marker",
  label: "PDF through Marker",
  types: ["pdf"],
  external: true,
  available: () => detectTool("marker"),
  convert: async (input) => {
    input.signal.throwIfAborted();
    input.report({ done: 0, total: null, unit: "pages", message: "Marker does not report progress" });
    await mkdir(input.workDir, { recursive: true });
    const output = await mkdtemp(join(input.workDir, "marker-"));
    try {
      return await runMarker(input, output);
    } finally {
      await rm(output, REMOVE);
    }
  },
};
