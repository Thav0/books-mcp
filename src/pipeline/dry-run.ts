// What an import would make, without the import: the first three stages on a folder of their own, which is
// removed after. No job is made, no database is opened and nothing is embedded.
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Shelf, Source } from "../catalog.ts";
import { LIBRARY } from "../paths.ts";
import type { QualityReport } from "../quality/report.ts";
import { chunkStage, qualityFile } from "./chunk.ts";
import { convertStage } from "./convert.ts";
import { detectStage, readDetected } from "./detect.ts";
import { assertJobSlug } from "./jobs.ts";
import type { Job, StageContext } from "./types.ts";

export async function dryRun(input: {
  source: Source;
  shelf: Omit<Shelf, "position"> | null;
  originName: string;
  inputPath: string;
}): Promise<{ type: string; report: QualityReport }> {
  // Before any folder is made: the stages name their files after the slug.
  assertJobSlug(input.source.slug);
  const parent = join(LIBRARY, "tmp");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "dry-"));
  try {
    // The stages read a job, so they get one that is never stored.
    const now = new Date().toISOString();
    const job: Job = {
      ...input,
      id: basename(dir),
      slug: input.source.slug,
      shelfId: input.source.shelfId,
      state: "running",
      stage: null,
      error: null,
      settings: {},
      cancelRequested: false,
      createdAt: now,
      updatedAt: now,
    };
    const ctx: StageContext = {
      job,
      slug: job.slug,
      input: job.inputPath,
      settings: job.settings,
      dir,
      report: () => {},
      signal: new AbortController().signal,
    };
    for (const stage of [detectStage, convertStage, chunkStage]) await stage.run(ctx);
    const report = JSON.parse(await readFile(qualityFile(dir, job.slug), "utf8")) as QualityReport;
    return { type: readDetected(dir)!.type, report };
  } finally {
    // Windows keeps a file busy for a moment after it closes.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
