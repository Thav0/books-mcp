// The one entry for the commands of the library.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { backupIndex, listBackups, restoreIndex } from "./backup.ts";
import type { Source } from "./catalog.ts";
import { externalTools } from "./convert/external.ts";
import { converterById, convertersFor, pickConverter } from "./convert/index.ts";
import type { SourceType } from "./convert/types.ts";
import { acquireWriterLock, DB_PATH, indexExists, openAppDatabase, openDatabase } from "./db.ts";
import { fillTextHashes } from "./guard/duplicates.ts";
import { countChangedSourceLines } from "./mcp.ts";
import { migrate } from "./migrate.ts";
import { qualityFile } from "./pipeline/chunk.ts";
import { EXTENSIONS } from "./pipeline/detect.ts";
import { dryRun, formatDryRun } from "./pipeline/dry-run.ts";
import { readGuardResult } from "./pipeline/guard.ts";
import {
  createImportJob,
  markDeadJobs,
  notResumable,
  refuseKnownFile,
  RESUMABLE,
  SHELF_ID,
  slugOf,
  titleOf,
} from "./pipeline/import.ts";
import { assertJobSlug, getJob, jobDir, listJobs, requestCancel } from "./pipeline/jobs.ts";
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
  "       node src/cli.ts import <file> --shelf <shelf id> [--slug <slug>] [--title <title>] [--converter <id>] [--allow-duplicate]",
  "       node src/cli.ts import <file> --shelf <shelf id> --dry-run [--converter <id> | --compare <id>,<id>]",
  "       node src/cli.ts converters",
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
  "       node src/cli.ts app [--port <n>] [--no-open]",
].join("\n");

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

// What each converter is on this machine, and the programs that the owner may install. No library is read.
async function convertersCommand(): Promise<void> {
  for (const type of Object.keys(EXTENSIONS) as SourceType[]) {
    const picked = (await pickConverter(type).catch(() => null))?.converter;
    const names = await Promise.all(
      convertersFor(type).map(async (converter) => {
        const availability = await converter.available();
        if (converter === picked) return `${converter.id} (default)`;
        if (!availability.ok) return `${converter.id} (${availability.reason})`;
        return `${converter.id} (${converter.external ? (availability.version ?? "installed") : "built in"})`;
      }),
    );
    log(`${type}: ${names.join(", ")}`);
  }
  for (const { label, availability } of await externalTools()) {
    log(availability.ok ? `${label} is installed${availability.version ? `, version ${availability.version}` : ""}` : availability.reason);
  }
}

type ImportArgs = {
  source: Source;
  hasTitle: boolean;
  file: string;
  isDryRun: boolean;
  converters: string[] | undefined; // the one of --converter, or those of --compare
  allowDuplicate: boolean;
};

// What the arguments of import say. Nothing of the file or of the library is read here.
function readImportArgs(args: string[]): ImportArgs {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      shelf: { type: "string" },
      slug: { type: "string" },
      title: { type: "string" },
      converter: { type: "string" },
      compare: { type: "string" },
      "dry-run": { type: "boolean" },
      "allow-duplicate": { type: "boolean" },
    },
  });
  if (positionals.length !== 1) throw new Error("import takes one file: node src/cli.ts import <file> --shelf <shelf id>");
  const { converter, compare } = values;
  const isDryRun = values["dry-run"] ?? false;
  const compared = compare?.split(",").map((id) => id.trim());
  if (compared && !isDryRun) throw new Error("--compare works only in a dry run, so add --dry-run or leave --compare out.");
  if (compared && converter !== undefined) {
    throw new Error("--converter and --compare do not go together, because --compare names the converters itself.");
  }
  if (compared && compared.length > 2) {
    throw new Error("--compare takes two converters at most, for example --compare liteparse,pdf-inspector.");
  }
  const converters = compared ?? (converter === undefined ? undefined : [converter]);
  // Asked before a job is made. Whether this converter reads the file is known only after the detect stage.
  const unknown = converters?.find((id) => !converterById(id));
  if (unknown !== undefined) {
    throw new Error(`there is no converter "${unknown}". See them with: node src/cli.ts converters`);
  }
  const { shelf: shelfId } = values;
  if (!shelfId) throw new Error("import needs a shelf: add --shelf <shelf id>");
  if (!SHELF_ID.test(shelfId)) {
    throw new Error(`a shelf id holds only lowercase letters, digits and hyphens, not "${shelfId}"`);
  }
  const file = resolve(positionals[0]!);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`there is no file at ${file}`);
  const slug = values.slug ?? slugOf(file);
  // Before the dry run too, which makes no job: a slug with a path in it would write outside its folder.
  assertJobSlug(slug);
  const title = values.title ?? titleOf(slug);
  const source: Source = { slug, shelfId, title, shortTitle: title, kind: "book", localOnly: false, licenceNote: null };
  const allowDuplicate = values["allow-duplicate"] ?? false;
  return { source, hasTitle: values.title !== undefined, file, isDryRun, converters, allowDuplicate };
}

async function importCommand(args: string[]): Promise<void> {
  const wanted = readImportArgs(args);
  const { source, file, converters } = wanted;
  if (wanted.isDryRun) {
    // A dry run keeps nothing, so the live index is not asked whether the shelf is new.
    const result = await dryRun({ source, shelf: null, originName: basename(file), inputPath: file, converters });
    return formatDryRun(result, source.slug).forEach(log);
  }
  // Asked now, and not after minutes of embedding.
  assertIndexReady();
  fillTextHashes(log);
  if (!wanted.allowDuplicate) await refuseKnownFile(file);
  const id = createImportJob({
    source,
    hasTitle: wanted.hasTitle,
    file,
    originName: basename(file),
    converter: converters?.[0],
    allowDuplicate: wanted.allowDuplicate,
  });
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
      throw new Error(notResumable(id, job.state));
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

async function appCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { port: { type: "string", default: "4319" }, "no-open": { type: "boolean" }, site: { type: "string" } },
  });
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65535) {
    throw new Error(`--port takes a number from 0 to 65535, not "${values.port}"`);
  }
  // The app server is loaded here and nowhere else, so no other command pays for it.
  const { runApp } = await import("./app/server.ts");
  const siteDir = values.site === undefined ? resolve(import.meta.dirname, "../ui/site") : resolve(values.site);
  await runApp({ port, open: !values["no-open"], siteDir });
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
    } else if (command === "converters" && args.length === 0) {
      await convertersCommand();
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
    } else if (command === "app") {
      await appCommand(args);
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
