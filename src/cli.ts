// The one entry for the commands of the library.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { backupIndex, listBackups, restoreIndex } from "./backup.ts";
import { readCatalog, type Catalog, type Source } from "./catalog.ts";
import { acquireWriterLock, DB_PATH, indexExists, openAppDatabase, openDatabase, type Db } from "./db.ts";
import { countChangedSourceLines } from "./mcp.ts";
import { migrate } from "./migrate.ts";
import { qualityFile } from "./pipeline/chunk.ts";
import { dryRun } from "./pipeline/dry-run.ts";
import { readGuardResult } from "./pipeline/guard.ts";
import {
  acquireRunnerLock,
  assertJobSlug,
  createJob,
  getJob,
  jobDir,
  listJobs,
  markInterrupted,
  requestCancel,
  RunnerLockTaken,
} from "./pipeline/jobs.ts";
import {
  assertIndexReady,
  assertPromoteAllowed,
  discardJob,
  liveJobIds,
  promoteJob,
  reconcileJobs,
} from "./pipeline/promote.ts";
import { startWorker, type WorkerLine } from "./pipeline/start.ts";
import type { JobState } from "./pipeline/types.ts";
import { evalCommand } from "./quality/eval.ts";
import { experimentCommand } from "./quality/experiment.ts";
import { guardCommand } from "./quality/guard-command.ts";
import { formatGuard } from "./quality/guard.ts";
import { questionsCommand } from "./quality/questions-command.ts";
import { formatQualityReport, type QualityReport } from "./quality/report.ts";

const USAGE = [
  "usage: node src/cli.ts migrate [--dry-run]",
  "       node src/cli.ts backup",
  "       node src/cli.ts restore <name>",
  "       node src/cli.ts check-source-lines",
  "       node src/cli.ts import <file> --shelf <shelf id> [--slug <slug>] [--title <title>] [--dry-run]",
  "       node src/cli.ts jobs",
  "       node src/cli.ts jobs resume <id>",
  "       node src/cli.ts jobs cancel <id>",
  '       node src/cli.ts promote <id> [--accept "<note>"]',
  "       node src/cli.ts discard <id>",
  "       node src/cli.ts guard <id>",
  "       node src/cli.ts guard replay <before> <after> --shelf <shelf id>",
  "       node src/cli.ts eval [--pin] [--trigger <text>]",
  "       node src/cli.ts questions [list]",
  '       node src/cli.ts questions add "<question>" --book <slug> [--heading <text>]',
  "       node src/cli.ts questions proposed",
  "       node src/cli.ts questions approve <number>",
  "       node src/cli.ts questions reject <number>",
  "       node src/cli.ts experiment run merge-small-chunks [--under <n>] [--only <slug>]...",
  "       node src/cli.ts experiment list",
  "       node src/cli.ts experiment show <id>",
  "       node src/cli.ts experiment promote <id>",
  "       node src/cli.ts experiment discard <id>",
].join("\n");

// The states of a job that still holds its slug, and the states that a job can be resumed from.
const HOLDS_SLUG: JobState[] = ["queued", "running", "interrupted", "review"];
const RESUMABLE: JobState[] = ["queued", "interrupted", "failed", "canceled"];
const PROGRESS_MS = 250;

const log = (line: string) => console.log(line);

// How many chunks would get another Source line from the server of today than from the one before the
// passage wrapper. It prints numbers only, and the answer for a library has to be 0.
function checkSourceLines(): void {
  if (!indexExists()) throw new Error(`there is no index at ${DB_PATH}`);
  const db = openDatabase({ readOnly: true });
  try {
    const { changed, chunks } = countChangedSourceLines(db);
    log(`${changed} of ${chunks} chunks would get another Source line`);
    if (changed) process.exitCode = 1;
  } finally {
    db.close();
  }
}

async function backupCommand(): Promise<void> {
  const lock = acquireWriterLock();
  try {
    const { name, reused } = await backupIndex();
    log(`backup ${reused ? "used again, the index has not changed" : "made"}: ${name}`);
  } finally {
    lock.release();
  }
}

function printBackups(): void {
  const backups = listBackups();
  if (!backups.length) log("there is no backup yet");
  for (const { name, kind, bytes } of backups) log(`${name}  ${kind}  ${(bytes / 1024 / 1024).toFixed(1)} MB`);
}

// A killed worker leaves its job as running. Holding the runner lock proves that no worker is alive.
function markDeadJobs(db: Db): void {
  let lock: { release(): void };
  try {
    lock = acquireRunnerLock();
  } catch (error) {
    if (error instanceof RunnerLockTaken) return;
    throw error;
  }
  try {
    markInterrupted(db);
  } finally {
    lock.release();
  }
}

function progressText(line: WorkerLine & { type: "progress" }): string {
  const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;
  const { stage, done, total, unit, message, elapsedMs, etaMs } = line;
  if (total === null) return `${stage}: working, ${seconds(elapsedMs)} elapsed`;
  const megabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
  const count = unit === "bytes" ? `${megabytes(done)} of ${megabytes(total)} MB` : `${done}/${total} ${unit}`;
  const percent = total ? Math.floor((done / total) * 100) : 100;
  const left = etaMs === null ? "" : `, ${seconds(etaMs)} left`;
  return `${stage}: ${count}, ${percent}%, ${seconds(elapsedMs)} elapsed${left}${message ? `, ${message}` : ""}`;
}

const printReport = (report: QualityReport) => formatQualityReport(report).forEach(log);

// Runs one job in its worker and prints what it says. No line holds any text of a chunk.
async function followWorker(jobId: string, reportFile?: string): Promise<void> {
  const words = { start: "started", skip: "skipped, it was done already", done: "done" };
  const end: { state?: JobState; error?: string } = {};
  let printedAt = -PROGRESS_MS;
  const { done } = startWorker(jobId, (line) => {
    if (line.type === "stage") {
      log(`${line.stage}: ${words[line.status]}`);
      if (reportFile && line.stage === "chunk" && line.status === "done") {
        printReport(JSON.parse(readFileSync(reportFile, "utf8")) as QualityReport);
      }
    } else if (line.type === "log") log(line.message);
    else if (line.type === "error") console.error((end.error = line.message));
    else if (line.type === "done") end.state = line.state;
    else if (line.stage === "embed" && performance.now() - printedAt >= PROGRESS_MS) {
      printedAt = performance.now();
      log(progressText(line));
    }
  });
  const { code, signal } = await done;
  if (end.state === "review") {
    // What the guard measured comes first, because it decides what the promote below will say.
    const guard = readGuardResult(jobDir(jobId));
    if (guard) formatGuard(guard).forEach(log);
    const accept = guard && guard.blocks + guard.warnings ? ' --accept "<why the findings are fine>"' : "";
    return log(
      `job ${jobId} waits for review. Make it live with: node src/cli.ts promote ${jobId}${accept}. Throw it away with: node src/cli.ts discard ${jobId}`,
    );
  }
  // The worker ends with 2 when another worker holds the runner lock, and it did not touch this job. The
  // other worker may be at work on this very job, after two resumes at the same moment.
  if (code === 2) {
    const state = stateOf(jobId);
    console.error(
      state === "running"
        ? `job ${jobId} is running already, in another process`
        : `job ${jobId} stays ${state ?? "as it is"}. When the other job has ended, run: node src/cli.ts jobs resume ${jobId}`,
    );
  }
  if (end.error === undefined) {
    console.error(
      end.state
        ? `job ${jobId} is ${end.state}`
        : `the worker ended early (${signal ?? `exit code ${code}`}). Run: node src/cli.ts jobs resume ${jobId}`,
    );
  }
  process.exitCode = 1;
}

function stateOf(jobId: string): JobState | undefined {
  const db = openAppDatabase();
  try {
    return getJob(db, jobId)?.state;
  } finally {
    db.close();
  }
}

const slugOf = (file: string) =>
  basename(file, extname(file))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const titleOf = (slug: string) =>
  slug
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

// What the live library knows about its shelves and sources. A library without an index knows nothing.
function liveCatalog(): Catalog {
  const db = indexExists() ? openDatabase({ readOnly: true }) : null;
  try {
    return readCatalog(db);
  } finally {
    db?.close();
  }
}

// What the arguments of import say. Nothing of the file or of the library is read here.
function readImportArgs(args: string[]): { source: Source; hasTitle: boolean; file: string; isDryRun: boolean } {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { shelf: { type: "string" }, slug: { type: "string" }, title: { type: "string" }, "dry-run": { type: "boolean" } },
  });
  if (positionals.length !== 1) throw new Error("import takes one file: node src/cli.ts import <file> --shelf <shelf id>");
  const { shelf: shelfId } = values;
  if (!shelfId) throw new Error("import needs a shelf: add --shelf <shelf id>");
  // A new shelf gets a search tool named after its id, so the id has the same rule as a slug.
  if (!/^[a-z0-9-]+$/.test(shelfId)) {
    throw new Error(`a shelf id holds only lowercase letters, digits and hyphens, not "${shelfId}"`);
  }
  const file = resolve(positionals[0]!);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`there is no file at ${file}`);
  const slug = values.slug ?? slugOf(file);
  // Before the dry run too, which makes no job: a slug with a path in it would write outside its folder.
  assertJobSlug(slug);
  const title = values.title ?? titleOf(slug);
  const source: Source = { slug, shelfId, title, shortTitle: title, kind: "book", localOnly: false, licenceNote: null };
  return { source, hasTitle: values.title !== undefined, file, isDryRun: values["dry-run"] ?? false };
}

// Makes the job row of an import and gives its id.
function createImportJob(wanted: Source, hasTitle: boolean, file: string): string {
  const catalog = liveCatalog();
  const known = catalog.sources.find((source) => source.slug === wanted.slug);
  if (known && known.shelfId !== wanted.shelfId) {
    throw new Error(
      `"${wanted.slug}" is on the shelf "${known.shelfId}" in the library. Import it with --shelf ${known.shelfId}, or pick another --slug.`,
    );
  }
  // A source that is in the library keeps what its row says: its kind, its licence note and whether it is
  // for local use only. The import brings new text, and a new title only when one was given.
  const source: Source = known
    ? { ...known, ...(hasTitle ? { title: wanted.title, shortTitle: wanted.shortTitle } : {}) }
    : wanted;
  const { slug, shelfId } = source;
  const shelf = catalog.shelves.some((row) => row.id === shelfId)
    ? null
    : {
        id: shelfId,
        toolName: `search_${shelfId.replaceAll("-", "_")}_knowledge`,
        title: shelfId,
        description: `Search the sources on the ${shelfId} shelf.`,
        guarded: false,
      };
  const db = openAppDatabase();
  try {
    // So that the line below names the state that the other job is really in.
    markDeadJobs(db);
    const other = listJobs(db).find((job) => job.slug === slug && HOLDS_SLUG.includes(job.state));
    if (other) {
      throw new Error(`job ${other.id} already imports "${slug}" and is ${other.state}. Deal with that job first, or pick another --slug.`);
    }
    return createJob(db, { source, shelf, originName: basename(file), inputPath: file }).id;
  } finally {
    db.close();
  }
}

async function importCommand(args: string[]): Promise<void> {
  const { source, hasTitle, file, isDryRun } = readImportArgs(args);
  if (isDryRun) {
    // A dry run keeps nothing, so the live index is not even asked whether the shelf is new.
    const { type, report } = await dryRun({ source, shelf: null, originName: basename(file), inputPath: file });
    log(`type: ${type}`);
    return printReport(report);
  }
  // Asked now, and not after minutes of embedding.
  assertIndexReady();
  const id = createImportJob(source, hasTitle, file);
  log(`job ${id}`);
  await followWorker(id, qualityFile(jobDir(id), source.slug));
}

function jobsCommand(): void {
  const db = openAppDatabase();
  try {
    markDeadJobs(db);
    // The index decides what is live, so a promote that was killed after its commit shows as done here.
    reconcileJobs(db);
    const live = liveJobIds();
    const jobs = listJobs(db);
    if (!jobs.length) log("there is no job yet");
    for (const { id, slug, shelfId, state, stage, updatedAt } of jobs) {
      log(`${id}  ${slug}  ${shelfId}  ${state}  ${stage ?? "-"}  ${updatedAt}  ${live.has(id) ? "live" : "not live"}`);
    }
  } finally {
    db.close();
  }
}

async function resumeCommand(id: string): Promise<void> {
  assertIndexReady();
  const db = openAppDatabase();
  try {
    markDeadJobs(db);
    const job = getJob(db, id);
    if (!job) throw new Error(`there is no job "${id}"`);
    if (!RESUMABLE.includes(job.state)) {
      throw new Error(`job ${id} is ${job.state}, and only a queued, interrupted, failed or canceled job can be resumed`);
    }
  } finally {
    db.close();
  }
  await followWorker(id);
}

async function promoteCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { accept: { type: "string" } } });
  if (positionals.length !== 1) throw new Error('promote takes one job: node src/cli.ts promote <id> [--accept "<note>"]');
  // Asked before anything is opened, so a refusal leaves no file behind.
  assertPromoteAllowed();
  const db = openAppDatabase();
  try {
    await promoteJob(db, positionals[0]!, log, { accept: values.accept });
  } finally {
    db.close();
  }
}

function discardCommand(id: string): void {
  const db = openAppDatabase();
  try {
    // A job whose worker was killed still says running, and nothing would ever end it.
    markDeadJobs(db);
    discardJob(db, id, log);
  } finally {
    db.close();
  }
}

function cancelCommand(id: string): void {
  const db = openAppDatabase();
  try {
    // A worker that was killed hears no cancel, so its job is first seen for what it is.
    markDeadJobs(db);
    const before = getJob(db, id)?.state;
    const state = requestCancel(db, id);
    if (before === "queued" || before === "running") {
      log(`job ${id}: ${state}${state === "running" ? ", it stops at the next step" : ""}`);
    } else {
      const next = RESUMABLE.includes(state)
        ? ` Go on with it: node src/cli.ts jobs resume ${id}. Throw it away: node src/cli.ts discard ${id}`
        : "";
      log(`job ${id} is ${state}, so there is nothing to cancel.${next}`);
    }
  } finally {
    db.close();
  }
}

async function main([command, ...args]: string[]): Promise<void> {
  try {
    if (command === "migrate" && args.every((arg) => arg === "--dry-run")) {
      await migrate({ dryRun: args.length > 0, log });
    } else if (command === "backup" && args.length === 0) {
      await backupCommand();
    } else if (command === "restore" && args.length === 1) {
      await restoreIndex(args[0]!, log);
    } else if (command === "check-source-lines" && args.length === 0) {
      checkSourceLines();
    } else if (command === "import") {
      await importCommand(args);
    } else if (command === "jobs" && args.length === 0) {
      jobsCommand();
    } else if (command === "jobs" && args[0] === "resume" && args.length === 2) {
      await resumeCommand(args[1]!);
    } else if (command === "jobs" && args[0] === "cancel" && args.length === 2) {
      cancelCommand(args[1]!);
    } else if (command === "promote") {
      await promoteCommand(args);
    } else if (command === "discard" && args.length === 1) {
      discardCommand(args[0]!);
    } else if (command === "questions") {
      await questionsCommand(args, log);
    } else if (command === "eval") {
      await evalCommand(args, log);
    } else if (command === "guard") {
      guardCommand(args, log);
    } else if (command === "experiment") {
      await experimentCommand(args, log);
    } else {
      console.error(USAGE);
      if (command === "restore" && args.length === 0) printBackups();
      process.exitCode = 1;
    }
  } catch (error) {
    // Each stop is one line that a person can act on, so there is no stack trace.
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv.slice(2));
