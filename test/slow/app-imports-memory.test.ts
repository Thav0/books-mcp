// Three imports in a row through the API with the real embedding model, then searches of what one of them
// brought. Each worker and each search process gives the memory of the model back when it ends, so the app
// stays small, and while a worker embeds the event stream says so at least once a second. It is not part of
// `pnpm test`, because it needs the model (it is downloaded on the first run) and takes a while. Run it
// with: pnpm test:slow
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppInfo, JobDetail, JobView, NewJob, SearchResponse } from "../../src/app/contract.ts";
import { makeTempLibrary } from "../fixtures/library.ts";
import { startApp, type App, type EventStream } from "../helpers/app.ts";
import { sections } from "../helpers/job-runs.ts";
import { envOf, ROOT } from "../helpers/library-commands.ts";

const LIMIT_BYTES = 300 * 1024 * 1024;
const WAIT_MS = 15 * 60_000;
const PAUSE_LIMIT_MS = 1000;

type Import = { id: string; ms: number; embedEvents: number; longestPauseMs: number; workerBytes: number };
const JSON_BODY = { "content-type": "application/json" };

// The `job` events that have arrived and were not read yet.
async function arrived(stream: EventStream): Promise<JobView[]> {
  const views: JobView[] = [];
  for (;;) {
    try {
      views.push((await stream.next("job", 300)).data as JobView);
    } catch {
      return views;
    }
  }
}

// A dropped file as the upload route leaves it, written by a process that reads this library folder.
function upload(library: string, name: string, text: string): string {
  const id = randomBytes(8).toString("hex");
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { writeFileSync } = await import("node:fs");
       const { uploadFile, writeUploadRecord } = await import("./src/app/uploads.ts");
       const [id, name, text] = JSON.parse(process.argv[1]);
       writeUploadRecord({ id, name, bytes: Buffer.byteLength(text), sha256: "", createdAt: new Date().toISOString() });
       writeFileSync(uploadFile(id), text);`,
      JSON.stringify([id, name, text]),
    ],
    { cwd: ROOT, env: envOf(library) },
  );
  return id;
}

async function importOne(app: App, stream: EventStream, library: string, n: number): Promise<Import> {
  const slug = `memory-${n}`;
  // Another count of sections for each, so no two files are the same.
  const wanted: NewJob = {
    uploadId: upload(library, `${slug}.md`, sections(60 + n)),
    slug,
    title: `Memory ${n}`,
    shelfId: "harbour",
  };
  const started = performance.now();
  const made = await app.json<JobView>("/api/jobs", {
    method: "POST",
    headers: JSON_BODY,
    body: JSON.stringify(wanted),
  });
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const job = await app.json<JobDetail>(`/api/jobs/${made.id}`);
    if (job.state === "review" && job.queuePosition === null) break;
    const fine = ["queued", "running", "review"].includes(job.state) && Date.now() < deadline;
    assert.ok(fine, `job ${made.id} is ${job.state} (${job.error}): ${job.log.join("\n")}`);
    await sleep(500);
  }
  const ms = Math.round(performance.now() - started);
  // The clock of the worker starts with the stage, so the first pause is the time to the first event.
  const embed = (await arrived(stream)).flatMap((view) =>
    view.id === made.id && view.progress?.stage === "embed" ? [view.progress] : [],
  );
  const pauses = embed.map((progress, i) => progress.elapsedMs - (embed[i - 1]?.elapsedMs ?? 0));
  return {
    id: made.id,
    ms,
    embedEvents: embed.length,
    longestPauseMs: Math.max(0, ...pauses),
    workerBytes: Math.max(0, ...embed.map((progress) => progress.rssBytes ?? 0)),
  };
}

test("after three imports and five searches with the real model the app holds less than 300 MB", async (t) => {
  const library = await makeTempLibrary();
  // The marker is all that this library needs. It has no index, so no fixture vector meets a real one.
  writeFileSync(join(library.dir, ".fixture-library"), "");
  const app = await startApp(t, library.dir, { env: { BOOKS_MCP_EMBEDDER: "real" } });
  // Registered after the stop of the app, so no file of the library is open when it is removed.
  t.after(library.remove);

  const stream = await app.events();
  const imports: Import[] = [];
  for (const n of [1, 2, 3]) imports.push(await importOne(app, stream, library.dir, n));
  const { rssBytes } = await app.json<AppInfo>("/api/app");
  const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(0)} MB`;
  console.log(`imports: ${imports.map(({ ms }) => `${(ms / 1000).toFixed(1)} s`).join(", ")}`);
  console.log(
    `embed progress: ${imports.map((one) => `${one.embedEvents} events, longest pause ${one.longestPauseMs} ms`).join("; ")}`,
  );
  console.log(`largest worker: ${megabytes(Math.max(...imports.map((one) => one.workerBytes)))}`);
  console.log(`app memory: ${megabytes(rssBytes)}`);
  assert.ok(rssBytes < LIMIT_BYTES, `the app holds ${rssBytes} bytes`);
  // The first import loads the model, which is the longest quiet stretch of an embed stage.
  assert.ok(imports[0]!.embedEvents > 0, "the first import sent no progress of its embed stage");
  for (const [i, one] of imports.entries()) {
    assert.ok(one.longestPauseMs <= PAUSE_LIMIT_MS, `import ${i + 1} was quiet for ${one.longestPauseMs} ms while it embedded`);
  }

  // A search that embeds its query loads the model too, in a process that ends with its answer.
  const promoted = await app.json<JobView>(`/api/jobs/${imports[0]!.id}/promote`, {
    method: "POST",
    headers: JSON_BODY,
    body: JSON.stringify({ accept: "an invented source of the memory test" }),
  });
  assert.equal(promoted.isLive, true);
  const searches: SearchResponse[] = [];
  for (const mode of ["hybrid", "vector", "hybrid", "vector", "hybrid"]) {
    const address = `/api/search?${new URLSearchParams({ q: `what does section ${searches.length + 3} say`, mode })}`;
    searches.push(await app.json<SearchResponse>(address));
  }
  const after = (await app.json<AppInfo>("/api/app")).rssBytes;
  const ms = (pick: (timings: SearchResponse["timings"]) => number) =>
    searches.map((found) => `${pick(found.timings).toFixed(0)} ms`).join(", ");
  console.log(`searches: ${ms((timings) => timings.totalMs)} (of which the process: ${ms((timings) => timings.startMs)})`);
  console.log(`app memory after the searches: ${megabytes(after)}`);
  for (const found of searches) {
    assert.ok(found.results.length > 0 && found.timings.startMs > 0, JSON.stringify(found.timings));
  }
  assert.ok(after < LIMIT_BYTES, `the app holds ${after} bytes after the searches`);
});
