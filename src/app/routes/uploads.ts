// The routes that take a dropped file, look at it and try it out. The body goes to disk as a stream, and all
// that opens the file runs in a child process.
import type { Hono } from "hono";
import { z } from "zod";
import type { Source } from "../../catalog.ts";
import { converterById } from "../../convert/index.ts";
import { ConverterFailed } from "../../convert/types.ts";
import { findDuplicates } from "../../guard/duplicates.ts";
import { INTAKE_LIMITS } from "../../guard/intake.ts";
import { knownInLibrary, type DryRun } from "../../pipeline/dry-run.ts";
import { slugOf, titleOf } from "../../pipeline/import.ts";
import { assertJobSlug, listJobs } from "../../pipeline/jobs.ts";
import { ApiFailure, type AppContext } from "../context.ts";
import type { DryRunView, UploadView } from "../contract/uploads.ts";
import { runTask, type Inspected } from "../tasks.ts";
import {
  neededUploads,
  newUploadId,
  readUpload,
  receiveFile,
  removeStaleUploads,
  removeUpload,
  uploadDir,
  uploadFile,
  writeUploadRecord,
} from "../uploads.ts";

const EMPTY = "this file is empty";
const uploadQuery = z.object({ name: z.string().min(1).max(255) });
const dryRunBody = z.object({
  slug: z.string(),
  title: z.string().min(1),
  shelfId: z.string().min(1),
  converters: z
    .array(z.string().refine((id) => converterById(id) !== undefined, "there is no converter with this id"))
    .min(1)
    .max(2)
    .optional(),
});

// A sweep that fails waits for the next start and never stops this one. When the jobs cannot be read, nothing
// is removed, because any upload may be needed.
function sweepUploads({ appDb }: AppContext): void {
  try {
    removeStaleUploads(neededUploads(listJobs(appDb)));
  } catch {}
}

function viewOf(id: string): UploadView {
  const view = readUpload(id)?.view;
  if (!view) throw new ApiFailure(404, "not-found", "There is no such upload.");
  return view as UploadView;
}

export function registerUploadRoutes(api: Hono, ctx: AppContext): void {
  sweepUploads(ctx);

  api.post("/api/uploads", async (c) => {
    const { name } = uploadQuery.parse(c.req.query());
    const { body } = c.req.raw;
    if (!body) throw new ApiFailure(400, "bad-request", EMPTY);
    const id = newUploadId();
    try {
      const { bytes, sha256 } = await receiveFile(body, uploadDir(id), INTAKE_LIMITS.maxFileBytes);
      if (bytes === 0) throw new ApiFailure(400, "bad-request", EMPTY);
      const found = await runTask<Inspected>("inspect", { file: uploadFile(id), originName: name }, c.req.raw.signal);
      const slug = slugOf(name);
      const view: UploadView = {
        id,
        name,
        bytes,
        sha256,
        ...found,
        duplicates: findDuplicates(knownInLibrary(), { fileSha256: sha256 }),
        suggested: { slug, title: titleOf(slug) },
      };
      writeUploadRecord({ id, name, bytes, sha256, createdAt: new Date().toISOString(), view });
      return c.json(view satisfies UploadView, 201);
    } catch (error) {
      removeUpload(id);
      throw error;
    }
  });

  api.get("/api/uploads/:id", (c) => c.json(viewOf(c.req.param("id")) satisfies UploadView));

  api.delete("/api/uploads/:id", (c) => {
    const id = c.req.param("id");
    if (neededUploads(listJobs(ctx.appDb)).has(id)) {
      throw new ApiFailure(409, "refused", "A job still reads this upload. Discard the job first.");
    }
    removeUpload(id);
    return c.body(null, 204);
  });

  api.post("/api/uploads/:id/dry-run", async (c) => {
    const view = viewOf(c.req.param("id"));
    const { slug, title, shelfId, converters } = dryRunBody.parse(await c.req.json().catch(() => undefined));
    try {
      assertJobSlug(slug);
    } catch (error) {
      throw new ApiFailure(400, "bad-request", (error as Error).message);
    }
    if (view.refused !== null) throw new ApiFailure(409, "refused", view.refused);
    // As the command line makes it for a dry run, which asks nothing of the catalog.
    const source: Source = { slug, shelfId, title, shortTitle: title, kind: "book", localOnly: false, licenceNote: null };
    const input = { source, shelf: null, originName: view.name, inputPath: uploadFile(view.id), converters };
    try {
      const result = await runTask<DryRun>("dry-run", input, c.req.raw.signal);
      return c.json({ slug, ...result } satisfies DryRunView);
    } catch (error) {
      if (!(error instanceof ConverterFailed)) throw error;
      // What a converter printed can name the files that it was given. The error answer hides their folder.
      throw new ApiFailure(409, "refused", error.message, error.lastLines.length ? error.lastLines : undefined);
    }
  });
}
