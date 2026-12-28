// The fifth stage: a copy of the live index with this source loaded into it. The guard measures on that
// copy, and the live index stays as it is until the owner promotes.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { rowsFingerprint } from "../backup.ts";
import {
  changeIdOf,
  copyIndexTo,
  createCatalogTables,
  createSchema,
  indexExists,
  indexState,
  openDatabase,
  openIndex,
} from "../db.ts";
import { getEmbedder } from "../embedding.ts";
import { DATA_TMP } from "../paths.ts";
import { embedStage } from "./embed.ts";
import { writeFileAtomic } from "./files.ts";
import { loadSource, sourceFilesSha256, VectorProfileMismatch } from "./load.ts";
import type { Job, Stage } from "./types.ts";

// The state of an index: its change id and its rows in a few numbers. Both are null when there is no index.
export type LiveState = { changeId: string | null; rows: string | null };
// What the index stage writes beside the guard copy: the state of the live index that the copy was made from,
// and the files of the job that were loaded into it.
export type Staged = { baseChangeId: string | null; baseRows: string | null; filesSha256: string; chunks: number };

export function guardCopyOf(jobId: string): string {
  return resolve(DATA_TMP, `guard-${jobId}.sqlite`);
}

const recordOf = (dir: string) => join(dir, "index.json");

// Also its side files, and the temporary file of a copy that was killed: all start with the same name.
export function removeGuardCopy(jobId: string): void {
  if (!existsSync(DATA_TMP)) return;
  for (const name of readdirSync(DATA_TMP)) {
    if (name.startsWith(`guard-${jobId}.sqlite`)) {
      // Windows keeps a file busy for a moment after it closes.
      rmSync(join(DATA_TMP, name), { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

// False when there is no live index to copy.
async function copyLiveIndex(file: string): Promise<boolean> {
  if (!indexExists()) return false;
  // Not read-only, for the same reason as in the embed stage: no WAL file stays beside the live index.
  const live = openDatabase();
  try {
    const state = indexState(live);
    if (state === "empty") return false;
    if (state === "legacy") {
      throw new Error("this library was made before the catalog tables. Run `node src/cli.ts migrate` first, then resume this job.");
    }
    if (state === "newer") throw new Error("the library was updated by a newer version. Update this program, then resume this job.");
    await copyIndexTo(live, file);
    return true;
  } finally {
    live.close();
  }
}

const NO_INDEX: LiveState = { changeId: null, rows: null };

// The state of the live index of this moment.
export function liveStateNow(): LiveState {
  if (!indexExists()) return NO_INDEX;
  // Not read-only, for the same reason as in the embed stage: no WAL file stays beside the live index.
  const live = openDatabase();
  try {
    const state = indexState(live);
    if (state === "empty") return NO_INDEX;
    // Only an index of this version is sure to have every table that the rows are counted in.
    return { changeId: changeIdOf(live), rows: state === "current" ? rowsFingerprint(live) : null };
  } finally {
    live.close();
  }
}

// Null when there is none, and for a file that cannot be read, so that the copy is made again.
export function readStaged(dir: string): Staged | null {
  const file = recordOf(dir);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Staged;
  } catch {
    return null;
  }
}

// True when the copy was made from this state of the live index and from the files that the job holds now.
export function isStagedFrom(staged: Staged | null, live: LiveState, slug: string, dir: string): boolean {
  return (
    staged !== null &&
    staged.baseChangeId === live.changeId &&
    staged.baseRows === live.rows &&
    staged.filesSha256 === sourceFilesSha256(slug, dir)
  );
}

// The base is the state of the live index that the copy was made from, and null when there was none.
export async function stageSource(job: Job, dir: string): Promise<Staged> {
  removeGuardCopy(job.id);
  const file = guardCopyOf(job.id);
  const copied = await copyLiveIndex(file);
  const guard = openIndex(file);
  try {
    const base = copied ? { baseChangeId: changeIdOf(guard), baseRows: rowsFingerprint(guard) } : { baseChangeId: null, baseRows: null };
    if (!copied) {
      createSchema(guard);
      createCatalogTables(guard, getEmbedder().profile);
    }
    // Read before the load, so that files that change under it give a record that no later check takes for theirs.
    const filesSha256 = sourceFilesSha256(job.slug, dir);
    const { chunks } = loadSource(guard, job.slug, dir);
    return { ...base, filesSha256, chunks };
  } finally {
    guard.close();
  }
}

export const indexStage: Stage = {
  name: "index",
  outputs: (ctx) => [guardCopyOf(ctx.job.id), recordOf(ctx.dir)],
  isDone(ctx) {
    if (!indexStage.outputs(ctx).every((file) => existsSync(file))) return false;
    // A copy of an older state lacks what went live since, and a copy of other files holds other vectors than
    // the job has now (a resume that embedded again). It is made again before the guard measures on it.
    if (!isStagedFrom(readStaged(ctx.dir), liveStateNow(), ctx.slug, ctx.dir)) return false;
    const guard = openIndex(guardCopyOf(ctx.job.id));
    try {
      const row = guard.prepare("select job_id from sources where slug = ?").get(ctx.slug) as
        | { job_id: string | null }
        | undefined;
      return row?.job_id === ctx.job.id;
    } finally {
      guard.close();
    }
  },
  async run(ctx) {
    // Removed first, so that this file is only ever there beside a complete copy.
    await rm(recordOf(ctx.dir), { force: true });
    try {
      const staged = await stageSource(ctx.job, ctx.dir);
      await writeFileAtomic(recordOf(ctx.dir), `${JSON.stringify(staged, null, 2)}\n`);
    } catch (error) {
      if (!(error instanceof VectorProfileMismatch)) throw error;
      removeGuardCopy(ctx.job.id);
      for (const file of embedStage.outputs(ctx)) await rm(file, { force: true });
      throw new Error(
        "these vectors were made with another model than the one in the index, so they were removed. Resume the job and it embeds again.",
        { cause: error },
      );
    }
  },
};
