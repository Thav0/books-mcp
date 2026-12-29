// The activity of the library, its backups and the three switches of the owner.
import type { Hono } from "hono";
import { z } from "zod";
import { type BackupFile, backupIndex, BACKUPS_KEPT, listBackups, restoreIndex } from "../../backup.ts";
import { acquireWriterLock, readMeta, type Db } from "../../db.ts";
import { INTAKE_LIMITS } from "../../guard/intake.ts";
import { LIBRARY } from "../../paths.ts";
import { listJobs } from "../../pipeline/jobs.ts";
import { listRunMetrics } from "../../quality/eval.ts";
import { readSettings, writeSettings } from "../../settings.ts";
import { announceLibrary, ApiFailure, withIndex, type AppContext } from "../context.ts";
import type { ActivityEntry, BackupMade, BackupView, RestoreResult, SettingsView } from "../contract/operations.ts";
import { metricsViewOf } from "../views.ts";


const limitQuery = z.coerce
  .number()
  .int()
  .min(1)
  .default(100)
  .transform((limit) => Math.min(limit, 500));

const switches = z.strictObject({
  wrapPassages: z.boolean().optional(),
  callLog: z.boolean().optional(),
  proposeQuestions: z.boolean().optional(),
});

// The name of a backup starts with its time on this machine, after `migrate-` for the one of a migrate.
function backupViewOf({ name, kind, bytes }: BackupFile): BackupView {
  const stamp = /^(?:migrate-)?(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(name);
  if (!stamp) return { name, kind, bytes, at: null };
  const [, year, month, day, hour, minute, second] = stamp.map(Number);
  const at = new Date(year!, month! - 1, day!, hour!, minute!, second!).toISOString();
  return { name, kind, bytes, at };
}

// Only what the library stores already. A restore, and who made a change, are stored nowhere yet.
function activityOf(appDb: Db): ActivityEntry[] {
  const jobs = listJobs(appDb).map(
    (job): ActivityEntry => ({
      at: job.updatedAt,
      kind: "import",
      title: job.source.title,
      detail: job.state,
      ref: { type: "job", id: job.id },
    }),
  );
  const runs = listRunMetrics(appDb).map((run): ActivityEntry => {
    const { recall5, total } = metricsViewOf(run.metrics.hybrid.all);
    const detail = `${run.trigger}: ${recall5} of ${total} in the first five`;
    return { at: run.at, kind: "eval", title: `eval run ${run.id}`, detail, ref: { type: "run", id: String(run.id) } };
  });
  const backups = listBackups()
    .map(backupViewOf)
    .map(
      ({ at, name, kind }): ActivityEntry => ({
        at: at ?? "",
        kind: "backup",
        title: name,
        detail: kind,
        ref: { type: "backup", id: name },
      }),
    );
  // An ISO time sorts as text, and the newest comes first.
  return [...jobs, ...runs, ...backups].sort((a, b) => b.at.localeCompare(a.at));
}

async function backUp(): Promise<BackupMade> {
  const lock = acquireWriterLock();
  try {
    return await backupIndex();
  } finally {
    lock.release();
  }
}

function settingsView({ origin }: AppContext): SettingsView {
  const meta = withIndex((db): Record<string, string> => (db ? readMeta(db) : {}));
  return {
    settings: readSettings(),
    facts: {
      libraryPath: LIBRARY,
      port: Number(new URL(origin).port),
      backupsKept: BACKUPS_KEPT,
      intake: INTAKE_LIMITS,
      model: meta.embed_model
        ? { model: meta.embed_model, dtype: meta.embed_dtype!, dims: Number(meta.embed_dims) }
        : null,
    },
  };
}

export function registerOperationRoutes(api: Hono, ctx: AppContext): void {
  api.get("/api/activity", (c) => {
    const limit = limitQuery.parse(c.req.query("limit"));
    return c.json(activityOf(ctx.appDb).slice(0, limit) satisfies ActivityEntry[]);
  });
  api.get("/api/backups", (c) => c.json(listBackups().map(backupViewOf).reverse() satisfies BackupView[]));
  api.post("/api/backups", async (c) => c.json((await backUp()) satisfies BackupMade, 201));
  api.post("/api/backups/:name/restore", async (c) => {
    const name = c.req.param("name");
    // Only a name of the list goes further, so a path in the address reaches nothing.
    if (!listBackups().some((file) => file.name === name)) {
      throw new ApiFailure(404, "not-found", "there is no backup with that name");
    }
    const lines: string[] = [];
    await restoreIndex(name, (line) => lines.push(line));
    announceLibrary(ctx.events);
    return c.json({ restored: name, lines } satisfies RestoreResult);
  });
  api.get("/api/settings", (c) => c.json(settingsView(ctx) satisfies SettingsView));
  api.put("/api/settings", async (c) => {
    writeSettings(switches.parse(await c.req.json().catch(() => undefined)));
    return c.json(settingsView(ctx) satisfies SettingsView);
  });
}
