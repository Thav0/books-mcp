// Runs the stages of one job, each from the files of the stage before it, so a kill costs one stage.
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename } from "node:path";
import { ConverterFailed } from "../convert/types.ts";
import type { Db } from "../db.ts";
import { chunkStage } from "./chunk.ts";
import { convertStage } from "./convert.ts";
import { detectStage } from "./detect.ts";
import { embedStage } from "./embed.ts";
import { removeTempFiles } from "./files.ts";
import { guardStage } from "./guard.ts";
import { indexStage } from "./index.ts";
import { addEvent, finishJob, getJob, isCancelRequested, jobDir, setStage } from "./jobs.ts";
import type { JobState, Progress, Stage, StageContext, StageName } from "./types.ts";

export const STAGES: Stage[] = [detectStage, convertStage, chunkStage, embedStage, indexStage, guardStage];

export type StageStatus = "start" | "skip" | "done";
export type RunHooks = {
  report: (progress: Progress) => void;
  onStage?: (stage: StageName, status: StageStatus) => void;
  signal: AbortSignal;
};

// The caller holds the runner lock and has claimed the job.
export async function runJob(
  db: Db,
  jobId: string,
  hooks: RunHooks,
): Promise<{ state: JobState; error?: string; lastLines?: string[] }> {
  const job = getJob(db, jobId);
  if (!job) throw new Error(`there is no job "${jobId}"`);
  if (job.state !== "running") throw new Error(`a job is claimed before it runs, and this one is ${job.state}`);
  const ctx: StageContext = {
    job,
    slug: job.slug,
    input: job.inputPath,
    settings: job.settings,
    dir: jobDir(job.id),
    report: hooks.report,
    signal: hooks.signal,
  };
  const stopped = () => (isCancelRequested(db, jobId) ? "canceled" : hooks.signal.aborted ? "interrupted" : null);
  const mark = (stage: StageName, status: StageStatus) => {
    addEvent(db, jobId, status, { stage });
    hooks.onStage?.(stage, status);
  };

  let current: StageName | null = null;
  try {
    await mkdir(ctx.dir, { recursive: true });
    await removeTempFiles(ctx.dir);
    for (const stage of STAGES) {
      if (stopped()) break;
      current = stage.name;
      setStage(db, jobId, stage.name);
      const done = stage.isDone ? await stage.isDone(ctx) : stage.outputs(ctx).every((file) => existsSync(file));
      if (done) {
        mark(stage.name, "skip");
        continue;
      }
      mark(stage.name, "start");
      await stage.run(ctx);
      const missing = stage.outputs(ctx).filter((file) => !existsSync(file));
      if (missing.length) {
        throw new Error(`the ${stage.name} stage did not write ${missing.map((file) => basename(file)).join(", ")}`);
      }
      mark(stage.name, "done");
    }
  } catch (error) {
    // A stage that threw the reason of the signal stopped because it was told to, and nothing failed.
    if (!hooks.signal.aborted || error !== hooks.signal.reason) {
      const message = (error as Error).message;
      // What a program printed before it stopped stays beside the message, which is one plain sentence.
      const printed = error instanceof ConverterFailed && error.lastLines.length ? { lastLines: error.lastLines } : {};
      addEvent(db, jobId, "failed", { stage: current, error: message, ...printed });
      finishJob(db, jobId, "failed", message);
      return { state: "failed", error: message, ...printed };
    }
  }
  // Asked again after the last stage, so a cancel or an abort that came during it still counts.
  const state = stopped() ?? "review";
  finishJob(db, jobId, state);
  return { state };
}
