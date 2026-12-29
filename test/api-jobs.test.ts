// The jobs of the app: a job from an upload on disk runs in a worker, is heard on the event stream, waits in
// the queue, is canceled, resumed, promoted and discarded, and is found again after a restart. All text is
// invented.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ApiError, JobDetail, JobState, JobView, NewJob } from "../src/app/contract.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { startApp, startAppOnCopy, type App, type EventStream } from "./helpers/app.ts";
import { sections, startJobProcess } from "./helpers/job-runs.ts";
import { envOf, ROOT } from "./helpers/library-commands.ts";

const WAIT_MS = 60_000;

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

// Makes the fake model take this long for each text, so a job can be watched while it embeds.
const slow = (ms: number) => ({ env: { BOOKS_MCP_FAKE_EMBED_MS: String(ms) } });

// A few lines against the functions of the app, in a process of their own, because the library folder is read
// only once by each process.
function inLibrary(library: string, code: string, args: unknown): string {
  return execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `const args = JSON.parse(process.argv[1]);\n${code}`, JSON.stringify(args)],
    { cwd: ROOT, env: envOf(library), encoding: "utf8" },
  );
}

// A dropped file as the upload route leaves it, and the folder that holds it.
function upload(library: string, name: string, text: string): { id: string; folder: string } {
  const id = randomBytes(8).toString("hex");
  const folder = inLibrary(
    library,
    `const { writeFileSync } = await import("node:fs");
     const { uploadDir, uploadFile, writeUploadRecord } = await import("./src/app/uploads.ts");
     const { id, name, text } = args;
     writeUploadRecord({ id, name, bytes: Buffer.byteLength(text), sha256: "", createdAt: new Date().toISOString() });
     writeFileSync(uploadFile(id), text);
     process.stdout.write(uploadDir(id));`,
    { id, name, text },
  );
  return { id, folder };
}

function sql(library: string, file: "app" | "books", query: string, ...values: string[]): Record<string, unknown>[] {
  const db = new DatabaseSync(join(library, "db", `${file}.sqlite`));
  try {
    return db.prepare(query).all(...values);
  } finally {
    db.close();
  }
}
const storedState = (library: string, id: string) => sql(library, "app", "select state from jobs where id = ?", id)[0]!.state;

const post = (app: App, path: string, body?: unknown) =>
  app.api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function refused(app: App, status: number, path: string, body?: unknown): Promise<ApiError["error"]> {
  const response = await post(app, path, body);
  const answer = (await response.json()) as ApiError;
  assert.equal(response.status, status, `${path}: ${JSON.stringify(answer)}`);
  return answer.error;
}

async function action(app: App, id: string, name: string, body: unknown = {}): Promise<JobView> {
  return app.json<JobView>(`/api/jobs/${id}/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const wantedJob = (uploadId: string, slug: string, shelfId = "harbour"): NewJob => ({
  uploadId,
  slug,
  title: "Harbour Charts",
  shortTitle: "Charts",
  kind: "notes",
  localOnly: true,
  shelfId,
  newShelf: { title: "Harbour", description: "Search the invented harbour notes." },
});

async function newJob(app: App, library: string, slug: string, text: string, shelfId?: string): Promise<JobView> {
  const { id } = upload(library, `${slug}.md`, text);
  const response = await post(app, "/api/jobs", wantedJob(id, slug, shelfId));
  const answer = await response.text();
  assert.equal(response.status, 201, answer);
  return JSON.parse(answer) as JobView;
}

// The job once it has this state and no longer runs or waits.
async function settled(app: App, id: string, state: JobState): Promise<JobDetail> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const job = await app.json<JobDetail>(`/api/jobs/${id}`);
    if (job.state === state && job.queuePosition === null) return job;
    assert.ok(Date.now() < deadline, `job ${id} is ${job.state} (${job.error}), not ${state}: ${job.log.join("\n")}`);
    await sleep(100);
  }
}

// The views of the `job` events, up to the first one that is wanted.
async function viewsUntil(stream: EventStream, wanted: (view: JobView) => boolean): Promise<JobView[]> {
  const views: JobView[] = [];
  do {
    views.push((await stream.next("job", WAIT_MS)).data as JobView);
  } while (!wanted(views.at(-1)!));
  return views;
}
const embeds = (id: string) => (view: JobView) => view.id === id && view.progress?.stage === "embed";

test("a job runs to review with an event for each stage, and promote makes it live", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir, slow(100));
  const stream = await app.events();
  const text = sections(6);
  const made = await newJob(app, library, "harbour-charts", text);
  assert.equal(made.queuePosition, 0);
  assert.equal(made.converter, null);

  const views = await viewsUntil(stream, (view) => view.state === "review" && view.queuePosition === null);
  const changes: string[] = [];
  const statuses = new Map<string, string>();
  for (const view of views) {
    for (const { name, status } of view.stages) {
      if (status === (statuses.get(name) ?? "waiting")) continue;
      statuses.set(name, status);
      changes.push(`${name} ${status}`);
    }
  }
  const stages = ["detect", "convert", "chunk", "embed", "index", "guard"];
  assert.deepEqual(changes, stages.flatMap((name) => [`${name} running`, `${name} done`]));
  const progress = views.flatMap((view) => (view.progress?.stage === "embed" ? [view.progress] : []));
  assert.ok(progress.length > 0, "no progress of the embed stage arrived");
  assert.equal(typeof progress[0]!.done, "number");
  assert.equal(progress[0]!.total, 6);
  assert.ok(progress[0]!.rssBytes! > 0, "a progress line carries the memory of the worker");

  const detail = await settled(app, made.id, "review");
  assert.equal(detail.isLive, false);
  assert.equal(detail.report!.chunks, 6);
  assert.equal(detail.guard!.slug, "harbour-charts");
  assert.deepEqual(detail.source, { shortTitle: "Charts", kind: "notes", localOnly: true, licenceNote: null });
  assert.equal(detail.newShelf!.toolName, "search_harbour_knowledge");
  assert.deepEqual([detail.errorLines, detail.acceptances], [[], []]);

  const promoted = await action(app, made.id, "promote");
  assert.deepEqual([promoted.state, promoted.isLive], ["done", true]);
  // The words of the file are in the library now, so the dropped file is not kept.
  assert.deepEqual(readdirSync(join(library, "tmp")).filter((name) => name.startsWith("upload-")), []);
  const rows = sql(library, "books", "select job_id from sources where slug = ?", "harbour-charts");
  assert.deepEqual(rows.map((row) => row.job_id), [made.id]);
  // The route tells of the new library before it tells of the job, so this order does not depend on the timer
  // that also looks for a new library.
  const told: string[] = [];
  for (;;) {
    const event = await stream.next(undefined, WAIT_MS);
    told.push(event.type);
    if (event.type === "job" && (event.data as JobView).state === "done") break;
  }
  assert.ok(told.includes("library"), `no library event came with the promote: ${told.join(", ")}`);

  // A job that ended is not kept for a tab that connects later. The job events are replayed before the
  // library event, because their keys are older.
  const later = await app.events();
  await later.next("library");
  await assert.rejects(later.next("job", 200), /no job event/);

  // The same file again, under another name.
  const again = upload(library, "harbour copy.md", text);
  const error = await refused(app, 409, "/api/jobs", wantedJob(again.id, "harbour-copy"));
  assert.equal(
    error.message,
    'this file is already in the library as "harbour-charts". To import it again, add --allow-duplicate.',
  );
  const allowed = await post(app, "/api/jobs", { ...wantedJob(again.id, "harbour-copy"), allowDuplicate: true });
  assert.equal(allowed.status, 201);
  const copy = (await allowed.json()) as JobView;
  await settled(app, copy.id, "review");
  const list = await app.json<JobView[]>("/api/jobs");
  assert.deepEqual(list.map((job) => job.id), [copy.id, made.id]);
});

test("a job whose guard warns is promoted only with a note, and the note may start with a hyphen", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  // Eight sections about one golden question of the fixture, so the passage that it expects leaves the top 5.
  const crowd = `# Rope Diary\n\n${Array.from(
    { length: 8 },
    (_, i) => `## Splice ${i + 1}\n\nhawser splice bollard, hawser splice bollard, entry ${i + 1}.`,
  ).join("\n\n")}\n`;
  const made = await newJob(app, library, "rope-diary", crowd, "product");
  const review = await settled(app, made.id, "review");
  assert.ok(review.guard!.blocks > 0);

  const error = await refused(app, 409, `/api/jobs/${made.id}/promote`, {});
  assert.ok(error.message.length > 0);
  assert.ok(error.detail!.some((line) => line.includes("golden-lost")), error.detail!.join("\n"));

  const note = "- the rope book repeats one passage on purpose";
  const promoted = await action(app, made.id, "promote", { accept: note });
  assert.deepEqual([promoted.state, promoted.isLive], ["done", true]);
  const detail = await app.json<JobDetail>(`/api/jobs/${made.id}`);
  assert.deepEqual(detail.acceptances.map((acceptance) => acceptance.note), [note]);
});

test("jobs run one after the other, a new listener hears the running one, and a waiting one can leave", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir, slow(300));
  const stream = await app.events();
  const first = await newJob(app, library, "first-charts", sections(6));
  const second = await newJob(app, library, "second-charts", sections(3));
  const third = await newJob(app, library, "third-charts", sections(2));
  assert.deepEqual([first.queuePosition, second.queuePosition, third.queuePosition], [0, 1, 2]);
  assert.equal(second.state, "queued");

  await viewsUntil(stream, embeds(first.id));
  // The waiting jobs say nothing while the first one runs, so only a replay can tell a new listener of them.
  const late = await app.events();
  const replayed: JobView[] = [];
  for (let i = 0; i < 3; i++) replayed.push((await late.next("job", 2000)).data as JobView);
  assert.deepEqual(replayed.map((view) => view.id), [first.id, second.id, third.id]);
  const current = replayed[0]!;
  assert.deepEqual([current.state, current.queuePosition, current.progress?.stage], ["running", 0, "embed"]);

  const list = await app.json<JobView[]>("/api/jobs");
  assert.deepEqual(
    list.map((job) => [job.id, job.queuePosition]),
    [[third.id, 2], [second.id, 1], [first.id, 0]],
  );
  const canceled = await action(app, third.id, "cancel");
  assert.deepEqual([canceled.state, canceled.queuePosition], ["canceled", null]);
  // A resumed job waits, although the store says canceled until a worker claims it, and it can leave again.
  const resumed = await action(app, third.id, "resume");
  assert.deepEqual([resumed.state, resumed.queuePosition], ["queued", 2]);
  const left = await action(app, third.id, "cancel");
  assert.deepEqual([left.state, left.queuePosition], ["canceled", null]);

  await settled(app, first.id, "review");
  await settled(app, second.id, "review");
  const never = await app.json<JobDetail>(`/api/jobs/${third.id}`);
  assert.deepEqual([never.state, never.stages.every((stage) => stage.status === "waiting")], ["canceled", true]);
});

test("a cancel that comes before the worker holds the job still stops it", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir, slow(200));
  const made = await newJob(app, library, "early-charts", sections(8));
  await action(app, made.id, "cancel");
  const stopped = await settled(app, made.id, "canceled");
  assert.notEqual(stopped.stages.at(-1)!.status, "done");
});

test("a running job is canceled, not discarded, then resumed, and a discard removes its files", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir, slow(200));
  const stream = await app.events();
  const { id: uploadId, folder } = upload(library, "net-charts.md", sections(8));
  const response = await post(app, "/api/jobs", wantedJob(uploadId, "net-charts"));
  const { id } = (await response.json()) as JobView;
  await viewsUntil(stream, embeds(id));

  const running = await refused(app, 409, `/api/jobs/${id}/discard`);
  assert.equal(running.message, `job ${id} is running. Cancel it first, then discard it.`);
  await action(app, id, "cancel");
  const canceled = await settled(app, id, "canceled");
  assert.notEqual(canceled.stages.at(-1)!.status, "done");

  // As the runner leaves a job whose converter failed.
  sql(library, "app", "update jobs set state = 'failed', error = 'the converter stopped' where id = ?", id);
  sql(
    library,
    "app",
    "insert into job_events (job_id, at, kind, data_json) values (?, ?, 'failed', ?)",
    id,
    new Date().toISOString(),
    JSON.stringify({ stage: "convert", lastLines: ["page 3 is torn"] }),
  );
  const failed = await app.json<JobDetail>(`/api/jobs/${id}`);
  assert.deepEqual(failed.errorLines, ["page 3 is torn"]);
  assert.equal(failed.stages.find((stage) => stage.name === "convert")!.status, "failed");

  await action(app, id, "resume");
  await settled(app, id, "review");
  const twice = await refused(app, 409, `/api/jobs/${id}/resume`);
  assert.equal(twice.message, `job ${id} is review, and only a queued, interrupted, failed or canceled job can be resumed`);

  assert.ok(existsSync(join(library, "jobs", id)) && existsSync(folder));
  const discarded = await action(app, id, "discard");
  assert.equal(discarded.state, "discarded");
  assert.deepEqual([existsSync(join(library, "jobs", id)), existsSync(folder)], [false, false]);
});

test("a discard keeps an upload that another job still reads, and the last discard removes it", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const { id: uploadId, folder } = upload(library, "tide-notes.md", sections(8));
  const jobs: JobView[] = [];
  for (const slug of ["tide-notes", "tide-notes-again"]) {
    const response = await post(app, "/api/jobs", wantedJob(uploadId, slug));
    const answer = await response.text();
    assert.equal(response.status, 201, answer);
    jobs.push(JSON.parse(answer) as JobView);
  }
  for (const job of jobs) await settled(app, job.id, "review");

  await action(app, jobs[0]!.id, "discard");
  assert.ok(existsSync(folder), "the upload of a job in review is gone");
  await action(app, jobs[1]!.id, "discard");
  assert.ok(!existsSync(folder), "the upload stays after its last job was discarded");
});

test("after a restart a cut off job is interrupted and can be resumed, and a waiting job runs", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir, slow(200));
  let current = app;
  try {
    const stream = await app.events();
    const first = await newJob(app, library, "cut-charts", sections(8));
    const second = await newJob(app, library, "waiting-charts", sections(2));
    await viewsUntil(stream, embeds(first.id));
    await app.stop();
    assert.equal(storedState(library, second.id), "queued");

    current = await startApp(t, library, slow(200));
    await settled(current, second.id, "review");
    const cut = (await current.json<JobView[]>("/api/jobs")).find((job) => job.id === first.id)!;
    assert.equal(cut.state, "interrupted");
    await current.stop();

    // A worker that was killed hard never says that it stopped.
    sql(library, "app", "update jobs set state = 'running' where id = ?", first.id);
    current = await startApp(t, library, slow(20));
    // No request was made yet: the start itself saw that the job is dead.
    assert.equal(storedState(library, first.id), "interrupted");
    await action(current, first.id, "resume");
    await settled(current, first.id, "review");
  } finally {
    // Here, because the removal of the library is registered before the stop of a later start.
    await current.stop();
  }
});

test("a job waits while a worker of the command line holds the runner lock, and runs after it", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const holder = await startJobProcess(t, library, "lock");
  try {
    const stream = await app.events();
    const made = await newJob(app, library, "locked-charts", sections(2));
    const said = (await stream.next("job-log", WAIT_MS)).data as { id: string; line: string };
    assert.equal(said.id, made.id);
    assert.match(said.line, /^another job is running on this library/);
    await viewsUntil(stream, (view) => view.queuePosition === 1);
    const blocked = await app.json<JobDetail>(`/api/jobs/${made.id}`);
    assert.deepEqual([blocked.state, blocked.queuePosition], ["queued", 1]);
    assert.equal(storedState(library, made.id), "queued");
    assert.ok(blocked.log.includes(said.line));

    holder.child.kill();
    await holder.exited;
    await settled(app, made.id, "review");
  } finally {
    holder.child.kill();
    await holder.exited;
  }
});

test("a request about an unknown upload, converter or job is refused", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  await refused(app, 404, "/api/jobs", wantedJob("0".repeat(16), "no-upload"));
  const { id } = upload(library, "tar-charts.md", sections(1));
  const wrong = await refused(app, 400, "/api/jobs", { ...wantedJob(id, "tar-charts"), converter: "abacus" });
  assert.equal(wrong.message, 'there is no converter "abacus"');
  await refused(app, 400, "/api/jobs", { ...wantedJob(id, "tar-charts"), shelfId: "Tar Shelf" });
  await refused(app, 400, "/api/jobs");
  await refused(app, 404, "/api/jobs/nothing/cancel");
  await refused(app, 404, "/api/jobs/nothing/discard");
  assert.equal((await app.api("/api/jobs/nothing")).status, 404);
  assert.deepEqual(await app.json<JobView[]>("/api/jobs"), []);
});
