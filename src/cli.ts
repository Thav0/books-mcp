// The one entry for the commands of the library.
import { backupIndex, listBackups, restoreIndex } from "./backup.ts";
import { acquireWriterLock, DB_PATH, indexExists, openDatabase } from "./db.ts";
import { countChangedSourceLines } from "./mcp.ts";
import { migrate } from "./migrate.ts";

const USAGE = [
  "usage: node src/cli.ts migrate [--dry-run]",
  "       node src/cli.ts backup",
  "       node src/cli.ts restore <name>",
  "       node src/cli.ts check-source-lines",
].join("\n");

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
