// src/ingest/embed.ts beside other writers: it waits for the writer lock at its end, backs the index up
// before it writes, and asks under the lock whether it may still write a source.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { copyOf, envOf, holdFile, indexOf, inspect, printed, ROOT, stateOf } from "./helpers/library-commands.ts";
import { bookRows } from "./helpers/promote-commands.ts";

// The fake embedder waits this long for each text, so the run of one source takes almost two seconds. A
// test has that long to take the lock or to change a row while the vectors are made.
const SLOW = { BOOKS_MCP_FAKE_EMBED_MS: "200" };

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

const lockOf = (library: string) => join(library, "db", "writer.lock");

const readIndex = (library: string) => ({
  changeId: stateOf(indexOf(library)).changeId,
  rows: inspect(indexOf(library), (db) =>
    [
      "select * from chunks order by id",
      "select id, hex(embedding) as bytes from chunks_vec order by id",
      "select id, headings, text from chunks_fts order by id",
    ].map((sql) => db.prepare(sql).all()),
  ),
});

// The script for one source, beside the test. A test that ends early stops it.
function startEmbed(t: TestContext, library: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [join(ROOT, "src/ingest/embed.ts"), "inspired"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: envOf(library, env),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
  const done = once(child, "close").then(([status]) => ({ status: status as number | null, stdout, stderr }));
  t.after(async () => {
    child.kill();
    await done;
  });
  // Also settles when the script ends early, so a test fails on its assertion and does not hang.
  const printedOnStderr = (text: string) =>
    Promise.race([
      new Promise<void>((resolve) => child.stderr.on("data", () => stderr.includes(text) && resolve())),
      done,
    ]);
  return {
    child,
    done,
    // The first progress line comes after the first look under the lock, so the lock is free again then.
    started: printedOnStderr("inspired ["),
    // The progress is redrawn in place, and its first new line comes when all vectors are made.
    embedded: printedOnStderr("\n"),
  };
}

test("the embed script waits for the writer lock at its end, and loses nothing", async (t) => {
  const library = await copyOf(t, template.dir);
  const old = readIndex(library);
  const run = startEmbed(t, library, SLOW);
  await run.started;
  const holder = await holdFile(t, "lock", lockOf(library));
  await run.embedded;
  await sleep(600);
  // The vectors are made and the script still waits: it wrote nothing beside the holder of the lock.
  assert.equal(run.child.exitCode, null);
  assert.deepStrictEqual(readIndex(library), old);
  await holder.stop();

  const ended = await run.done;
  assert.equal(ended.status, 0, ended.stderr);
  const now = readIndex(library);
  assert.notEqual(now.changeId, old.changeId);
  assert.deepStrictEqual(now.rows, old.rows);
});

test("the embed script gives up on a writer lock that stays taken, and changes nothing", async (t) => {
  const library = await copyOf(t, template.dir);
  const old = readIndex(library);
  const run = startEmbed(t, library, { ...SLOW, BOOKS_MCP_LOCK_WAIT_MS: "300" });
  await run.started;
  const holder = await holdFile(t, "lock", lockOf(library));

  const ended = await run.done;
  assert.equal(ended.status, 1, ended.stdout);
  // All vectors were made, so the refusal is the one of the end of the run.
  assert.match(ended.stderr, / 100% /);
  assert.match(ended.stderr, /another process is writing to the library/);
  assert.deepStrictEqual(readIndex(library), old);
  await holder.stop();
});

test("the embed script makes its backup before it writes", async (t) => {
  const library = await copyOf(t, template.dir);
  const file = join(library, "chunks", "inspired.jsonl");
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  assert.ok(lines.length > 3);
  assert.equal(bookRows(indexOf(library), "inspired"), lines.length);
  // The first lines only, so the ids stay valid.
  writeFileSync(file, `${lines.slice(0, 3).join("\n")}\n`);
  printed(library, "src/ingest/embed.ts", "inspired");

  const backups = readdirSync(join(library, "backups")).filter(
    (name) => name.endsWith(".sqlite") && !name.startsWith("migrate-"),
  );
  assert.equal(backups.length, 1);
  assert.equal(bookRows(join(library, "backups", backups[0]!), "inspired"), lines.length);
  assert.equal(bookRows(indexOf(library), "inspired"), 3);
});

test("the embed script asks again under the lock whether it may write a source", async (t) => {
  const library = await copyOf(t, template.dir);
  const old = readIndex(library);
  const run = startEmbed(t, library, SLOW);
  await run.started;
  inspect(indexOf(library), (db) => db.prepare("update sources set job_id = ? where slug = 'inspired'").run(randomUUID()));
  // The change came while the vectors were made, so only a second look can see it.
  assert.equal(run.child.exitCode, null);

  const ended = await run.done;
  assert.equal(ended.status, 1, ended.stdout);
  assert.match(ended.stderr, / 100% /);
  assert.match(ended.stderr, /made by an import job: inspired/);
  assert.deepStrictEqual(readIndex(library), old);
});
