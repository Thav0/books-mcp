// The sixth stage: the guard measures on the copy of the index stage what this source does to the search of
// the library, and writes guard.json. Its findings never fail the job: the owner reads them before a promote.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { indexExists, openAppDatabase, openDatabase, openIndex, type Db } from "../db.ts";
import { findDuplicates, readKnownSources } from "../guard/duplicates.ts";
import type { ContentFlag } from "../guard/hygiene.ts";
import { DATA_MARKDOWN } from "../paths.ts";
import { cachedQueryEmbedder } from "../quality/cache.ts";
import { hashOf, readGolden, readGuardQueries } from "../quality/golden.ts";
import { countsOf, duplicateSentence, flagSentence, runGuard, type GuardFinding, type GuardResult } from "../quality/guard.ts";
import { readDetected } from "./detect.ts";
import { writeFileAtomic } from "./files.ts";
import { guardCopyOf, liveStateNow, type LiveState } from "./index.ts";
import { sourceFilesSha256 } from "./load.ts";
import type { Job, Stage } from "./types.ts";

export function guardFileOf(dir: string): string {
  return join(dir, "guard.json");
}

// Null when there is none, and for a file that this version cannot read, so that the stage writes it again.
export function readGuardResult(dir: string): GuardResult | null {
  const file = guardFileOf(dir);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  try {
    const result = JSON.parse(text) as GuardResult;
    return result.version === 1 ? result : null;
  } catch {
    return null;
  }
}

// True when the result was made against this state of the live index, from these files of the job, and
// against the two question files as they are now.
export function isGuardFresh(result: GuardResult, live: LiveState, filesSha256: string): boolean {
  return (
    result.liveChangeId === live.changeId &&
    result.liveRows === live.rows &&
    result.filesSha256 === filesSha256 &&
    result.questionsSha256 === hashOf(readGolden()) &&
    result.guardQueriesSha256 === hashOf(readGuardQueries())
  );
}

// What the library already holds of this source, and what in its text asks for a second look. The queries
// cannot see either of them. A duplicate waits for a yes of the owner, unless the import already had one,
// or the source that it repeats is the one that this import replaces.
function sourceFindings(job: Job, dir: string, live: Db | null): GuardFinding[] {
  const file = join(dir, "convert.json");
  const converted = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as {
    textSha256?: string;
    flags?: ContentFlag[];
  };
  const known = live ? readKnownSources(live, DATA_MARKDOWN).sources : [];
  const found = findDuplicates(known, { fileSha256: readDetected(dir)?.sha256, textSha256: converted.textSha256 });
  const about = { shelf: job.shelfId, query: null };
  return [
    ...found.map((duplicate): GuardFinding => ({
      level: job.settings.allowDuplicate || duplicate.slug === job.slug ? "note" : "warn",
      rule: `duplicate-${duplicate.by}`,
      ...about,
      message: duplicateSentence(duplicate, job.slug),
    })),
    ...(converted.flags ?? []).map(
      (flag): GuardFinding => ({ level: "note", rule: "content-flag", ...about, message: flagSentence(flag) }),
    ),
  ];
}

// Opens the live index (when there is one) and the guard copy of the job, runs the guard with cached query vectors
// and writes guard.json.
export async function guardJob(
  job: Job,
  dir: string,
  onProgress?: (done: number, total: number) => void,
): Promise<GuardResult> {
  const copyFile = guardCopyOf(job.id);
  // SQLite would make an empty index for a missing file, and the guard would measure that.
  if (!existsSync(copyFile)) throw new Error("this job has no guard copy, so there is nothing to measure.");
  const appDb = openAppDatabase();
  let live: Db | null = null;
  let copy: Db | null = null;
  try {
    // Not read-only, for the same reason as in the embed stage: no WAL file stays beside the live index.
    live = indexExists() ? openDatabase() : null;
    copy = openIndex(copyFile);
    // Read before the run, so that files that change under it give a result that no later check takes for fresh.
    const filesSha256 = sourceFilesSha256(job.slug, dir);
    const measured = await runGuard({
      live,
      copy,
      slug: job.slug,
      shelfId: job.shelfId,
      chunkFile: join(dir, `${job.slug}.jsonl`),
      golden: readGolden(),
      guardQueries: readGuardQueries(),
      options: { embed: cachedQueryEmbedder(appDb).embed },
      onProgress,
    });
    const findings = [...measured.findings, ...sourceFindings(job, dir, live)];
    const result: GuardResult = { ...measured, findings, ...countsOf(findings), filesSha256 };
    await writeFileAtomic(guardFileOf(dir), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    copy?.close();
    live?.close();
    appDb.close();
  }
}

export const guardStage: Stage = {
  name: "guard",
  outputs: (ctx) => [guardFileOf(ctx.dir)],
  isDone(ctx) {
    const result = readGuardResult(ctx.dir);
    return result !== null && isGuardFresh(result, liveStateNow(), sourceFilesSha256(ctx.job.slug, ctx.dir));
  },
  async run(ctx) {
    await guardJob(ctx.job, ctx.dir, (done, total) => {
      ctx.report({ stage: "guard", done, total, unit: "queries" });
      // A cancel or a stop of the worker ends the guard at its next query.
      ctx.signal.throwIfAborted();
    });
  },
};
