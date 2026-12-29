// The jobs of the app: made from an upload, listed, canceled, resumed, promoted and discarded. Each route does
// the steps of the command of the command line that has its name, with the same functions.
import { existsSync, readFileSync } from "node:fs";
import type { Hono } from "hono";
import { z } from "zod";
import { converterById } from "../../convert/index.ts";
import { fillTextHashes } from "../../guard/duplicates.ts";
import { qualityFile } from "../../pipeline/chunk.ts";
import { readGuardResult } from "../../pipeline/guard.ts";
import { createImportJob, notResumable, refuseKnownFile, RESUMABLE, SHELF_ID } from "../../pipeline/import.ts";
import { getJob, jobDir, listJobs } from "../../pipeline/jobs.ts";
import { assertIndexReady, discardJob, readAcceptances, reconcileJobs } from "../../pipeline/promote.ts";
import type { Job } from "../../pipeline/types.ts";
import type { QualityReport } from "../../quality/report.ts";
import { announceLibrary, ApiFailure, type AppContext } from "../context.ts";
import type { JobDetail, JobView, NewJob } from "../contract/jobs.ts";
import { createJobQueue } from "../job-queue.ts";
import { runCli } from "../run-cli.ts";
import { neededUploads, readUpload, removeUpload, uploadIdOfPath } from "../uploads.ts";

const newJobBody = z.object({
  uploadId: z.string(),
  slug: z.string(),
  title: z.string().trim().min(1),
  shortTitle: z.string().trim().min(1).optional(),
  kind: z.enum(["book", "course", "web", "transcript", "notes"]).optional(),
  localOnly: z.boolean().optional(),
  licenceNote: z.string().nullable().optional(),
  // A new shelf gets a search tool named after its id, so the id has the rule that the import command has.
  shelfId: z.string().regex(SHELF_ID, "a shelf id holds only lowercase letters, digits and hyphens"),
  newShelf: z.object({ title: z.string().trim().min(1), description: z.string().trim().min(1) }).optional(),
  converter: z.string().optional(),
  allowDuplicate: z.boolean().optional(),
}) satisfies z.ZodType<NewJob>;

const promoteBody = z.object({ accept: z.string().optional() });

const body = <T>(request: { json(): Promise<unknown> }, schema: z.ZodType<T>): Promise<T> =>
  request
    .json()
    .catch(() => undefined)
    .then((value) => schema.parse(value));

export function registerJobRoutes(api: Hono, ctx: AppContext): void {
  const db = ctx.appDb;
  const queue = createJobQueue(ctx);
  queue.start();

  function found(id: string): Job {
    const job = getJob(db, id);
    if (!job) throw new ApiFailure(404, "not-found", `there is no job "${id}"`);
    return job;
  }
  const viewOf = (id: string): JobView => queue.view(found(id));

  // A job whose worker was killed still says running, and a promote that was killed left its job in review.
  function tidy(): void {
    queue.markDead();
    reconcileJobs(db);
  }

  function errorLines(job: Job): string[] {
    if (job.state !== "failed") return [];
    const event = db
      .prepare("select data_json from job_events where job_id = ? and kind = 'failed' order by rowid desc limit 1")
      .get(job.id) as { data_json: string } | undefined;
    return event ? ((JSON.parse(event.data_json) as { lastLines?: string[] }).lastLines ?? []) : [];
  }

  function detail(job: Job): JobDetail {
    const dir = jobDir(job.id);
    const quality = qualityFile(dir, job.slug);
    const { shortTitle, kind, localOnly, licenceNote } = job.source;
    const shelf = job.shelf;
    return {
      ...queue.view(job),
      source: { shortTitle, kind, localOnly, licenceNote },
      newShelf: shelf && { id: shelf.id, toolName: shelf.toolName, title: shelf.title, description: shelf.description },
      log: queue.logOf(job.id),
      errorLines: errorLines(job),
      report: existsSync(quality) ? (JSON.parse(readFileSync(quality, "utf8")) as QualityReport) : null,
      guard: readGuardResult(dir),
      acceptances: readAcceptances(dir).map(({ note, at }) => ({ note, at })),
    };
  }

  api.post("/api/jobs", async (c) => {
    const wanted = await body(c.req, newJobBody);
    const upload = readUpload(wanted.uploadId);
    if (!upload) throw new ApiFailure(404, "not-found", "There is no such upload. Drop the file again.");
    const { converter, allowDuplicate = false, slug, title, shelfId } = wanted;
    if (converter !== undefined && !converterById(converter)) {
      throw new ApiFailure(400, "bad-request", `there is no converter "${converter}"`);
    }
    // The steps and their order are those of the import command.
    assertIndexReady();
    fillTextHashes(() => {});
    if (!allowDuplicate) await refuseKnownFile(upload.file);
    const id = createImportJob({
      source: {
        slug,
        shelfId,
        title,
        shortTitle: wanted.shortTitle ?? title,
        kind: wanted.kind ?? "book",
        localOnly: wanted.localOnly ?? false,
        licenceNote: wanted.licenceNote ?? null,
      },
      hasTitle: true,
      file: upload.file,
      originName: upload.name,
      converter,
      allowDuplicate,
      newShelf: wanted.newShelf,
    });
    queue.add(id);
    return c.json(viewOf(id) satisfies JobView, 201);
  });

  api.get("/api/jobs", (c) => {
    tidy();
    return c.json(queue.views(listJobs(db)) satisfies JobView[]);
  });

  api.get("/api/jobs/:id", (c) => {
    tidy();
    return c.json(detail(found(c.req.param("id"))) satisfies JobDetail);
  });

  api.post("/api/jobs/:id/cancel", (c) => {
    const { id } = found(c.req.param("id"));
    // A worker that was killed hears no cancel, so its job is first seen for what it is.
    queue.markDead();
    queue.cancel(id);
    return c.json(viewOf(id) satisfies JobView);
  });

  api.post("/api/jobs/:id/resume", (c) => {
    const { id } = found(c.req.param("id"));
    assertIndexReady();
    queue.markDead();
    const { state } = found(id);
    if (!RESUMABLE.includes(state)) {
      const message = notResumable(id, state);
      throw new ApiFailure(409, "refused", message);
    }
    queue.add(id);
    return c.json(viewOf(id) satisfies JobView);
  });

  // The dropped file of a job that ended goes, unless another job could still read the same file.
  function dropUpload(job: Job): void {
    const upload = uploadIdOfPath(job.inputPath);
    if (upload && !neededUploads(listJobs(db)).has(upload)) removeUpload(upload);
  }

  // In a child process that ends, so a second run of the guard never loads a model into the app.
  api.post("/api/jobs/:id/promote", async (c) => {
    const job = found(c.req.param("id"));
    const { id } = job;
    const { accept } = await body(c.req, promoteBody);
    // Joined with "=", so a note that starts with a hyphen is not read as an option.
    const run = await runCli(["promote", id, ...(accept === undefined ? [] : [`--accept=${accept}`])]);
    if (run.code !== 0) {
      throw new ApiFailure(409, "refused", run.stderr.at(-1) ?? "the promote did not run", run.stdout);
    }
    dropUpload(job);
    announceLibrary(ctx.events);
    queue.publish(id);
    return c.json(viewOf(id) satisfies JobView);
  });

  api.post("/api/jobs/:id/discard", (c) => {
    const { id } = found(c.req.param("id"));
    queue.markDead();
    const job = found(id);
    if (queue.isRunning(id) || job.state === "running") {
      throw new ApiFailure(409, "refused", `job ${id} is running. Cancel it first, then discard it.`);
    }
    discardJob(db, id, () => {});
    queue.forget(id);
    dropUpload(job);
    queue.publish(id);
    return c.json(viewOf(id) satisfies JobView);
  });
}
