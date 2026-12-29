// Copies of the live index: the automatic backups that are made before a change, and the way back to one
// of them. A backup file is only read, and a restore writes into the live file, never over it.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { exportCatalog, readSeed } from "./catalog.ts";
import {
  acquireWriterLock,
  changeIdOf,
  copyIndexTo,
  DB_PATH,
  indexExists,
  indexState,
  openIndex,
  replaceIndexFrom,
  touchChangeId,
  type Db,
} from "./db.ts";
import { getEmbedder } from "./embedding.ts";
import { failpoint, isFailpointSet } from "./failpoint.ts";
import {
  BACKUPS_DIR,
  isSoundCopy,
  migrateIndex,
  removeUnfinishedCopies,
  rowCounts,
  timeStamp,
  UUID,
} from "./migrate.ts";
import { DATA_TMP } from "./paths.ts";

export { BACKUPS_DIR };
export type BackupFile = { name: string; kind: "automatic" | "migrate"; bytes: number };

const AUTOMATIC = new RegExp(`^\\d{8}-\\d{6}-(legacy|${UUID})(-\\d+)?\\.sqlite$`);
const MIGRATE = /^migrate-\d{8}-\d{6}(-\d+)?\.sqlite$/;

// Oldest first: by the time in the name, and two files of the same second by the time they were written.
export function listBackups(): BackupFile[] {
  if (!existsSync(BACKUPS_DIR)) return [];
  const files = readdirSync(BACKUPS_DIR).flatMap((name) => {
    const kind = AUTOMATIC.test(name) ? "automatic" : MIGRATE.test(name) ? "migrate" : null;
    if (!kind) return [];
    const { size, mtimeMs } = statSync(join(BACKUPS_DIR, name));
    return [{ name, kind, bytes: size, at: name.replace("migrate-", "").slice(0, 15), written: mtimeMs } as const];
  });
  files.sort((a, b) => a.at.localeCompare(b.at) || a.written - b.written);
  return files.map(({ name, kind, bytes }) => ({ name, kind, bytes }));
}

function freeName(changeId: string): string {
  const stem = `${timeStamp()}-${changeId}`;
  let name = `${stem}.sqlite`;
  // Two backups of one second meet here: of a legacy index, or of one that changed under its change id.
  for (let n = 2; existsSync(join(BACKUPS_DIR, name)); n++) name = `${stem}-${n}.sqlite`;
  return name;
}

// The rows of an index in a few numbers, to tell whether a copy still holds what the index holds. It is read
// beside the change id wherever a later step asks whether the index is still the one it knew, because the
// embed script of an older version writes without moving the change id.
export function rowsFingerprint(db: Db): string {
  const sums = db
    .prepare("select coalesce(sum(tokens), 0) as tokens, coalesce(sum(length(text)), 0) as letters from chunks")
    .get() as { tokens: number; letters: number };
  return [...rowCounts(db), sums.tokens, sums.letters].join();
}

function fingerprintOf(file: string): string | null {
  try {
    // Opened writable, so that closing it leaves no WAL file beside the copy.
    const copy = openIndex(file);
    try {
      return rowsFingerprint(copy);
    } finally {
      copy.close();
    }
  } catch {
    return null;
  }
}

// The caller holds the writer lock, so that the rows cannot change between the copy and its check.
export async function backupIndex(): Promise<{ name: string; reused: boolean }> {
  // Opening a missing file would make an empty index.
  if (!indexExists()) throw new Error(`there is no index to back up (${DB_PATH} does not exist)`);
  removeUnfinishedCopies();
  const live = openIndex(DB_PATH);
  try {
    const state = indexState(live);
    if (state === "empty") throw new Error(`there is nothing to back up, the index at ${DB_PATH} holds no chunk`);
    // A legacy index has no change id, so nothing tells whether an older copy of it is still the same.
    const changeId = state === "legacy" ? "legacy" : changeIdOf(live);
    if (state !== "legacy") {
      // The change id alone does not prove it: the embed script of an older version writes without moving
      // it. So a copy is used again only when it also holds the same rows.
      const rows = rowsFingerprint(live);
      const made = listBackups()
        .filter((file) => file.kind === "automatic" && file.name.includes(`-${changeId}`))
        .reverse()
        .find((file) => fingerprintOf(join(BACKUPS_DIR, file.name)) === rows);
      if (made) return { name: made.name, reused: true };
    }

    const name = freeName(changeId);
    const file = join(BACKUPS_DIR, name);
    await copyIndexTo(live, file);
    let sound = false;
    try {
      sound = isSoundCopy(file, rowCounts(live));
    } finally {
      // A copy that failed its check must never be listed, or used again.
      if (!sound) rmSync(file, { force: true });
    }
    if (!sound) throw new Error(`the backup ${file} failed its check, so it was deleted`);
    return { name, reused: false };
  } finally {
    live.close();
  }
}

// The automatic backups that stay after a new one was made.
export const BACKUPS_KEPT = 10;

// Only after a change has committed: before that, the oldest backup may be the one that is being restored.
export function pruneBackups(keep = BACKUPS_KEPT): string[] {
  const automatic = listBackups().filter((file) => file.kind === "automatic");
  const old = automatic.slice(0, Math.max(0, automatic.length - keep)).map((file) => file.name);
  for (const name of old) rmSync(join(BACKUPS_DIR, name));
  return old;
}

// The prepared copy of a restore, the temporary name it has while it is written, and its side files. The
// tmp folder is shared with other tools, so only these exact names are ever deleted there.
const RESTORE_FILE = new RegExp(`^restore-${UUID}\\.sqlite(\\.${UUID}\\.tmp)?(-wal|-shm|-journal)?$`);

// Also what a killed run left behind.
function removeRestoreFiles(): void {
  if (!existsSync(DATA_TMP)) return;
  for (const name of readdirSync(DATA_TMP)) {
    if (RESTORE_FILE.test(name)) rmSync(join(DATA_TMP, name), { force: true });
  }
}

// Makes a copy of a backup in the schema of today, with a change id that no reader has seen. The live
// index takes it over as it is, so it is never seen without its catalog.
async function prepareCopy(backupFile: string, file: string): Promise<{ counts: number[]; wasLegacy: boolean }> {
  const from = openIndex(backupFile);
  let counts: number[];
  try {
    counts = rowCounts(from);
    await copyIndexTo(from, file);
  } finally {
    from.close();
  }

  const copy = openIndex(file);
  let state: string;
  try {
    state = indexState(copy);
    if (state === "legacy") migrateIndex(copy, getEmbedder().profile, readSeed());
    else if (state === "current") touchChangeId(copy);
    if (indexState(copy) !== "current") {
      const why = state === "newer" ? "a newer version made this backup" : "this backup holds no index";
      throw new Error(`nothing was restored: ${why}`);
    }
  } finally {
    copy.close();
  }
  if (!isSoundCopy(file, counts)) throw new Error("the copy of the backup failed its check, so nothing was restored");
  return { counts, wasLegacy: state === "legacy" };
}

const HAND_MOVE = `If the index is damaged, move ${DB_PATH} away by hand and run this again.`;

// An index that is gone or holds no chunk has nothing to lose, so it needs no backup before a restore. One
// that cannot be read is never moved or overwritten by this code: a person decides that.
function liveHoldsChunks(): boolean {
  if (!indexExists()) return false;
  try {
    const live = openIndex(DB_PATH);
    try {
      return indexState(live) !== "empty";
    } finally {
      live.close();
    }
  } catch (error) {
    throw new Error(`nothing was restored: the index cannot be read (${(error as Error).message}). ${HAND_MOVE}`, {
      cause: error,
    });
  }
}

async function backupBeforeRestore(): Promise<{ name: string; reused: boolean }> {
  try {
    return await backupIndex();
  } catch (error) {
    const reason = (error as Error).message.replace(/\.$/, "");
    throw new Error(`nothing was restored: ${reason}. ${HAND_MOVE}`, { cause: error });
  }
}

export async function restoreIndex(name: string, log: (line: string) => void): Promise<void> {
  const lock = acquireWriterLock();
  try {
    removeRestoreFiles();
    // A name of the list is a plain file name, so a path never matches one.
    if (!listBackups().some((file) => file.name === name)) {
      throw new Error(`"${name}" is not the name of a backup. Run node src/cli.ts restore to see the list.`);
    }
    const saved = liveHoldsChunks() ? await backupBeforeRestore() : null;
    log(
      saved
        ? `backup of the index as it is now: ${saved.name} (${saved.reused ? "used again" : "made"})`
        : "the index holds no chunk now, so no backup of it was made",
    );

    try {
      const prepared = join(DATA_TMP, `restore-${randomUUID()}.sqlite`);
      const { counts, wasLegacy } = await prepareCopy(join(BACKUPS_DIR, name), prepared);
      log(`prepared a copy of ${name}${wasLegacy ? " and made its catalog" : ""}`);
      failpoint("restore:after-prepare");

      await replaceIndexFrom(prepared, DB_PATH, {
        // The kill test copies one page per step and stops near the end, when most pages are written.
        pages: isFailpointSet("restore:mid-replace") ? 1 : undefined,
        afterStep: ({ remainingPages }) => {
          if (remainingPages <= 1) failpoint("restore:mid-replace");
        },
      });
      const live = openIndex(DB_PATH);
      try {
        if (rowCounts(live).join() !== counts.join()) {
          const back = saved ? ` Restore ${saved.name} to go back.` : "";
          throw new Error(`the live index does not have the rows of ${name}.${back}`);
        }
        exportCatalog(live);
      } finally {
        live.close();
      }
      log(`restored: the live index holds the ${counts[0]} chunks of ${name}`);
    } finally {
      removeRestoreFiles();
    }

    const pruned = pruneBackups();
    log(`old backups deleted: ${pruned.join(", ") || "none"}`);
  } finally {
    lock.release();
  }
}
