// The upload routes: what a dropped file is said to be, what stops it, what is kept of it and what a dry run
// makes of it. Every file and every text here is invented.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ApiError, DryRunView, UploadView } from "../src/app/contract.ts";
import { ApiFailure } from "../src/app/context.ts";
import { receiveFile } from "../src/app/uploads.ts";
import { openAppDatabase } from "../src/db.ts";
import { createJob, listJobs } from "../src/pipeline/jobs.ts";
import { makeZip } from "./fixtures/archives.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { makePdf, SAMPLE } from "./fixtures/pdf.ts";
import { startApp, startAppOnCopy, type App } from "./helpers/app.ts";
import { envOf, printed, ROOT } from "./helpers/library-commands.ts";
import { importToReview } from "./helpers/promote-commands.ts";

const TEXT = "# Lamp Book\n\n## Wicks\n\nTrim the wick at dusk.\n\n## Oil\n\nFill the oil to the brass line.\n";
const PDF = Buffer.from(makePdf(SAMPLE));

// Plays Marker: it fails with the path that it was given, or it stays busy and ignores a polite stop.
const FAKE_MARKER = `
import { renameSync, writeFileSync } from "node:fs";
const [mode, mark, ...args] = process.argv.slice(2);
if (args.at(-1) === "--version") console.log("marker 1.0.0");
else if (mode === "fail") {
  console.error("could not read " + args[0]);
  process.exitCode = 3;
} else {
  process.on("SIGTERM", () => {});
  writeFileSync(mark + ".part", JSON.stringify([process.ppid, process.pid]));
  renameSync(mark + ".part", mark);
  setTimeout(() => {}, 60_000);
}
`;

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

const upload = (app: App, name: string, data: string | Buffer, init: RequestInit = {}) =>
  app.api(`/api/uploads?name=${encodeURIComponent(name)}`, { method: "POST", body: new Uint8Array(Buffer.from(data)), ...init });

async function uploaded(app: App, name: string, data: string | Buffer): Promise<UploadView> {
  const response = await upload(app, name, data);
  const text = await response.text();
  assert.equal(response.status, 201, text);
  return JSON.parse(text) as UploadView;
}

const dryRun = (app: App, id: string, body: Record<string, unknown> = {}, init: RequestInit = {}) =>
  app.api(`/api/uploads/${id}/dry-run`, {
    method: "POST",
    body: JSON.stringify({ slug: "lamp-book", title: "Lamp Book", shelfId: "product", ...body }),
    ...init,
  });

async function errorOf(response: Response, status: number): Promise<ApiError["error"]> {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return (JSON.parse(text) as ApiError).error;
}

const tmpOf = (library: string) => (existsSync(join(library, "tmp")) ? readdirSync(join(library, "tmp")) : []);
const uploadsIn = (library: string) => tmpOf(library).filter((name) => name.startsWith("upload-"));
const fileOf = (library: string, id: string) => join(library, "tmp", `upload-${id}`, "file");

async function until(what: string, check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `not in time: ${what}`);
    await sleep(20);
  }
}

// The command that the app takes for Marker, and the file where a busy one writes its process ids.
async function fakeMarker(t: TestContext, mode: "fail" | "sleep") {
  const folder = await makeTempLibrary();
  t.after(folder.remove);
  const script = join(folder.dir, "fake-marker.mjs");
  writeFileSync(script, FAKE_MARKER);
  const mark = join(folder.dir, "pids.json");
  return { mark, env: { BOOKS_MCP_TOOL_MARKER: JSON.stringify([process.execPath, script, mode, mark]) } };
}

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

// Waits for the busy program and gives the ids of the task process and of the program that it started.
async function busyPids(t: TestContext, mark: string): Promise<number[]> {
  await until("the converter started its program", () => existsSync(mark));
  const pids = JSON.parse(readFileSync(mark, "utf8")) as number[];
  t.after(() => pids.filter((pid) => !gone(pid)).forEach((pid) => process.kill(pid, "SIGKILL")));
  return pids;
}

test("an upload is written as it is, described by its content and read back", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const view = await uploaded(app, "Lamp Book_two.md", TEXT);
  assert.match(view.id, /^[0-9a-f]{16}$/);
  assert.deepEqual(view, {
    id: view.id,
    name: "Lamp Book_two.md",
    bytes: Buffer.byteLength(TEXT),
    sha256: createHash("sha256").update(TEXT).digest("hex"),
    type: "markdown",
    pdf: null,
    refused: null,
    converters: view.converters,
    duplicates: [],
    suggested: { slug: "lamp-book-two", title: "Lamp Book Two" },
  });
  assert.deepEqual(
    view.converters.map(({ id, isDefault, available, reason }) => ({ id, isDefault, available, reason })),
    [{ id: "markdown", isDefault: true, available: true, reason: null }],
  );
  assert.equal(readFileSync(fileOf(library, view.id), "utf8"), TEXT);
  assert.deepEqual(await app.json(`/api/uploads/${view.id}`), view);
});

test("a PDF gives its page count, and its default converter comes first", async (t) => {
  const { app } = await startAppOnCopy(t, template.dir);
  const view = await uploaded(app, "tides.pdf", PDF);
  assert.equal(view.type, "pdf");
  assert.deepEqual(view.pdf, { pages: SAMPLE.length, pagesWithText: SAMPLE.length });
  assert.deepEqual([view.converters[0]!.id, view.converters[0]!.isDefault], ["liteparse", true]);
  assert.equal(view.converters.filter((converter) => converter.isDefault).length, 1);
});

test("the bytes of a source that the library holds are named as its duplicate", async (t) => {
  const library = await makeTempLibrary();
  cpSync(template.dir, library.dir, { recursive: true });
  const id = importToReview(library.dir, "lamp-notes", 3);
  printed(library.dir, "src/cli.ts", "promote", id, "--accept", "made for a test");
  const app = await startApp(t, library.dir);
  t.after(library.remove);
  const view = await uploaded(app, "other-name.md", readFileSync(join(library.dir, "lamp-notes.md")));
  assert.deepEqual(view.duplicates, [{ slug: "lamp-notes", by: "file" }]);
});

test("a file that an intake rule stops is still an upload, with the sentence beside it", async (t) => {
  const { app } = await startAppOnCopy(t, template.dir);
  const named = await uploaded(app, "notes.pdf", TEXT);
  assert.equal(named.refused, 'this file is named ".pdf", and its content is a Markdown text');
  assert.equal(named.type, "markdown");

  const bomb = makeZip([
    { name: "mimetype", data: "application/epub+zip" },
    { name: "zeros.bin", data: Buffer.alloc(1024 * 1024), method: 8 },
  ]);
  const packed = await uploaded(app, "lamps.epub", bomb);
  assert.match(packed.refused!, /^this archive is packed [\d,]+ times smaller than its content, and the limit is 200$/);
  assert.equal(packed.type, "epub");

  const unknown = await uploaded(app, "thing.bin", Buffer.from([0, 1, 2, 3]));
  assert.match(unknown.refused!, /^this file cannot be read: /);
  assert.deepEqual([unknown.type, unknown.converters], [null, []]);

  const error = await errorOf(await dryRun(app, named.id), 409);
  assert.equal(error.message, named.refused);
});

test("an empty body and a name that is missing or too long are refused, and nothing is kept", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  assert.equal((await errorOf(await upload(app, "empty.md", ""), 400)).message, "this file is empty");
  await errorOf(await app.api("/api/uploads", { method: "POST", body: "lamp" }), 400);
  await errorOf(await upload(app, "a".repeat(256), "lamp"), 400);
  assert.deepEqual(uploadsIn(library), []);
});

test("an upload that is cut off leaves no folder", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const sent = request({
    host: "127.0.0.1",
    port: app.port,
    method: "POST",
    path: "/api/uploads?name=cut.md",
    headers: { authorization: `Bearer ${app.token}`, "content-length": "1000000" },
    agent: false,
  });
  sent.on("error", () => {});
  sent.write("a".repeat(10_000));
  // Cut only after the app began to write, or the test would pass with nothing to remove.
  await until("the app began to write", () => uploadsIn(library).length === 1);
  sent.destroy();
  await until("the folder is removed", () => uploadsIn(library).length === 0, 5000);
});

test("a body over the limit stops with 413 and leaves no folder", async (t) => {
  const temp = await makeTempLibrary();
  t.after(temp.remove);
  const folder = join(temp.dir, "upload");
  let pulled = 0;
  async function* pieces() {
    for (let i = 0; i < 10; i++) {
      pulled++;
      yield Buffer.alloc(500, "a");
    }
  }
  await assert.rejects(receiveFile(pieces(), folder, 1000), (error: unknown) => {
    assert.ok(error instanceof ApiFailure, String(error));
    assert.deepEqual([error.status, error.code], [413, "too-large"]);
    assert.match(error.message, /^this file has \d+ KB, and the limit is 1 KB$/);
    return true;
  });
  assert.ok(pulled < 10, `the stream was read to its end, ${pulled} pieces`);
  assert.equal(existsSync(folder), false);

  const kept = await receiveFile(pieces(), folder, 5000);
  assert.equal(kept.bytes, 5000);
  assert.equal(readFileSync(join(folder, "file")).length, 5000);
});

test("a dry run gives one run for each converter, and refuses a wrong request", async (t) => {
  const { app } = await startAppOnCopy(t, template.dir);
  const text = await uploaded(app, "lamp-book.md", TEXT);
  const one = (await (await dryRun(app, text.id)).json()) as DryRunView;
  assert.deepEqual([one.slug, one.type, one.runs.map((run) => run.converter)], ["lamp-book", "markdown", ["markdown"]]);
  assert.deepEqual(one.runs[0]!.structure.headings, { "1": 1, "2": 2 });
  assert.equal(one.runs[0]!.structure.headingsTotal, 3);

  const pdf = await uploaded(app, "tides.pdf", PDF);
  const two = (await (await dryRun(app, pdf.id, { converters: ["liteparse", "pdf-inspector"] })).json()) as DryRunView;
  assert.deepEqual(two.runs.map((run) => run.converter), ["liteparse", "pdf-inspector"]);

  const wrong = [
    { converters: ["nothing"] },
    { converters: ["liteparse", "pdf-inspector", "marker"] },
    { converters: [] },
    { slug: "../lamp" },
    { slug: "original" },
    { title: "" },
  ];
  for (const body of wrong) {
    assert.equal((await errorOf(await dryRun(app, pdf.id, body), 400)).code, "bad-request", JSON.stringify(body));
  }
  await errorOf(await app.api(`/api/uploads/${pdf.id}/dry-run`, { method: "POST", body: "{" }), 400);
  await errorOf(await dryRun(app, "0".repeat(16)), 404);
});

test("a dry run leaves the index, the job list and the jobs folder as they were", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const state = () => {
    const db = openAppDatabase(join(library, "db", "app.sqlite"));
    try {
      return {
        index: createHash("sha256").update(readFileSync(join(library, "db", "books.sqlite"))).digest("hex"),
        jobs: listJobs(db),
        folder: existsSync(join(library, "jobs")) ? readdirSync(join(library, "jobs")) : null,
        dry: tmpOf(library).filter((name) => name.startsWith("dry-")),
      };
    } finally {
      db.close();
    }
  };
  const view = await uploaded(app, "lamp-book.md", TEXT);
  const was = state();
  assert.equal((await dryRun(app, view.id)).status, 200);
  assert.deepEqual(state(), was);
});

test("a converter that fails gives 409 with its reason and its last lines, with no path of the library", async (t) => {
  const { env } = await fakeMarker(t, "fail");
  const { library, app } = await startAppOnCopy(t, template.dir, { env });
  const view = await uploaded(app, "tides.pdf", PDF);
  const error = await errorOf(await dryRun(app, view.id, { converters: ["marker"] }), 409);
  assert.equal(error.message, "Marker stopped with an error (exit code 3)");
  assert.equal(error.detail?.length, 1);
  assert.match(error.detail![0]!, /^could not read <library>.+original\.pdf$/);
  assert.ok(!error.detail![0]!.includes(library), error.detail![0]);
});

test("a dry run whose request is dropped ends its process and the program that it started", async (t) => {
  const { mark, env } = await fakeMarker(t, "sleep");
  const { app } = await startAppOnCopy(t, template.dir, { env });
  const view = await uploaded(app, "tides.pdf", PDF);
  const controller = new AbortController();
  const dropped = assert.rejects(dryRun(app, view.id, { converters: ["marker"] }, { signal: controller.signal }));
  const pids = await busyPids(t, mark);
  controller.abort();
  await dropped;
  await until("both processes ended", () => pids.every(gone));
});

test("the task process ends by itself when its parent is gone", async (t) => {
  const { mark, env } = await fakeMarker(t, "sleep");
  const library = await makeTempLibrary();
  t.after(library.remove);
  const inputPath = join(library.dir, "tides.pdf");
  writeFileSync(inputPath, PDF);
  const source = { slug: "tides", shelfId: "product", title: "Tides", shortTitle: "Tides", kind: "book" };
  // Started as runTask starts it, so that it leads a group of its own.
  const child = spawn(process.execPath, [join(ROOT, "src/app/task-process.ts"), "dry-run"], {
    stdio: ["pipe", "pipe", "ignore"],
    detached: process.platform !== "win32",
    env: envOf(library.dir, env),
  });
  t.after(() => void child.kill("SIGKILL"));
  const closed = once(child, "close");
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stdin.write(`${JSON.stringify({ source, shelf: null, originName: "tides.pdf", inputPath, converters: ["marker"] })}\n`);
  const pids = await busyPids(t, mark);
  child.stdin.end();
  await until("both processes ended", () => pids.every(gone));
  await closed;
  assert.equal(out, "");
});

test("DELETE removes the folder, and an id that is no upload id reaches nothing", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const view = await uploaded(app, "lamp-book.md", TEXT);
  const remove = () => app.api(`/api/uploads/${view.id}`, { method: "DELETE" });
  assert.equal((await remove()).status, 204);
  assert.deepEqual(uploadsIn(library), []);
  assert.equal((await remove()).status, 204);
  await errorOf(await app.api(`/api/uploads/${view.id}`), 404);

  // As a path this id names the folder of the databases.
  const outside = "x%2F..%2F..%2Fdb";
  await errorOf(await app.api(`/api/uploads/${outside}`), 404);
  await errorOf(await dryRun(app, outside), 404);
  assert.equal((await app.api(`/api/uploads/${outside}`, { method: "DELETE" })).status, 204);
  assert.ok(existsSync(join(library, "db", "books.sqlite")), "the database is gone");
});

test("DELETE keeps an upload that a job still reads", async (t) => {
  const library = await makeTempLibrary();
  cpSync(template.dir, library.dir, { recursive: true });
  const [held, dropped] = ["6", "7"].map((digit) => digit.repeat(16)) as [string, string];
  const db = openAppDatabase(join(library.dir, "db", "app.sqlite"));
  const jobFor = (id: string, slug: string) => {
    const file = fileOf(library.dir, id);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "lamp");
    const source = { slug, shelfId: "product", title: slug, shortTitle: slug, kind: "book" as const };
    return createJob(db, {
      source: { ...source, localOnly: false, licenceNote: null },
      shelf: null,
      originName: "a.md",
      inputPath: file,
    });
  };
  jobFor(held, "held");
  db.prepare("update jobs set state = 'review' where slug = 'held'").run();
  db.prepare("update jobs set state = 'discarded' where id = ?").run(jobFor(dropped, "dropped").id);
  db.close();
  const app = await startApp(t, library.dir);
  t.after(library.remove);

  const error = await errorOf(await app.api(`/api/uploads/${held}`, { method: "DELETE" }), 409);
  assert.equal(error.code, "refused");
  assert.match(error.message, /A job still reads this upload/);
  assert.ok(existsSync(fileOf(library.dir, held)), "the file of a job in review is gone");
  assert.equal((await app.api(`/api/uploads/${dropped}`, { method: "DELETE" })).status, 204);
  assert.ok(!existsSync(fileOf(library.dir, dropped)));
});

test("the start removes each upload older than a day that no job needs", async (t) => {
  const library = await makeTempLibrary();
  cpSync(template.dir, library.dir, { recursive: true });
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
  const make = (id: string, hours: number) => {
    const file = fileOf(library.dir, id);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "lamp");
    const record = { id, name: "a.md", bytes: 4, sha256: "", createdAt: hoursAgo(hours).toISOString() };
    writeFileSync(join(file, "..", "upload.json"), JSON.stringify(record));
    return file;
  };
  const [old, recent, queued, discarded, bare] = ["1", "2", "3", "4", "5"].map((digit) => digit.repeat(16));
  make(old!, 25);
  make(recent!, 1);
  const db = openAppDatabase(join(library.dir, "db", "app.sqlite"));
  const jobFor = (id: string, slug: string) => {
    const source = { slug, shelfId: "product", title: slug, shortTitle: slug, kind: "book" as const };
    return createJob(db, {
      source: { ...source, localOnly: false, licenceNote: null },
      shelf: null,
      originName: "a.md",
      inputPath: make(id, 25),
    });
  };
  jobFor(queued!, "waiting");
  db.prepare("update jobs set state = 'discarded' where id = ?").run(jobFor(discarded!, "dropped").id);
  db.close();
  // An upload that the end of the process cut off has no record, so the age of its folder counts.
  const folder = join(library.dir, "tmp", `upload-${bare}`);
  mkdirSync(folder);
  utimesSync(folder, hoursAgo(25), hoursAgo(25));
  // A dry run that was stopped leaves its folder, which can hold a copy of the file.
  const [oldDry, newDry] = ["dry-old111", "dry-new222"].map((name) => join(library.dir, "tmp", name)) as [string, string];
  for (const dry of [oldDry, newDry]) {
    mkdirSync(dry);
    writeFileSync(join(dry, "copy.md"), "lamp");
  }
  utimesSync(oldDry, hoursAgo(25), hoursAgo(25));

  await startApp(t, library.dir);
  t.after(library.remove);
  assert.deepEqual(uploadsIn(library.dir).sort(), [`upload-${recent}`, `upload-${queued}`]);
  assert.deepEqual([existsSync(oldDry), existsSync(newDry)], [false, true]);
});
