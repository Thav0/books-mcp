// The order of the last steps of `promote` and `discard`: what a kill or a failed write leaves behind, what
// one job may touch of another, and who is refused before anything is written. All text is invented.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { buildFixtureLibrary, makeTempLibrary, writeFixtureFiles } from "./fixtures/library.ts";
import {
  assertKilled,
  cli,
  copyOf,
  envOf,
  indexOf,
  inspect,
  killedAt,
  stateOf,
} from "./helpers/library-commands.ts";
import { bookRows, guardOf, importToReview, jobOf } from "./helpers/promote-commands.ts";

const WITHOUT_MARKER = join(import.meta.dirname, "helpers", "promote-without-marker.ts");

// A migrated library with two jobs in review. Each test works on its own copy of it.
let template: Awaited<ReturnType<typeof makeTempLibrary>>;
let first: string;
let second: string;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
  first = importToReview(template.dir, "harbour-log", 4);
  second = importToReview(template.dir, "quarry-log", 3);
});
after(() => template.remove());

// The marker and the files of a library, and no index yet.
async function libraryWithoutIndex(t: TestContext): Promise<string> {
  const library = await makeTempLibrary();
  t.after(library.remove);
  await writeFixtureFiles(library.dir);
  return library.dir;
}

// The line of this job in `jobs` has to match, and the command has to succeed.
function assertListed(library: string, id: string, state: string, live: "live" | "not live"): void {
  const jobs = cli(library, "jobs");
  assert.equal(jobs.status, 0, jobs.stderr);
  const line = jobs.stdout.split("\n").find((row) => row.startsWith(id));
  assert.ok(line, jobs.stdout);
  const columns = line.split("  ");
  assert.deepStrictEqual([columns[3], columns.at(-1)], [state, live], line);
}

test("a promote killed while it makes a new index leaves a library that every command can read", async (t) => {
  const library = await libraryWithoutIndex(t);
  const id = importToReview(library, "harbour-log", 3);
  assert.equal(existsSync(indexOf(library)), false);

  assertKilled(killedAt(library, "promote:in-new-index", "promote", id));
  assertListed(library, id, "review", "not live");
  const backup = cli(library, "backup");
  assert.doesNotMatch(backup.stderr, /^\s+at /m);
  // A kill leaves no table or all of them. Tables without the catalog would be a half made index.
  const tables = inspect(indexOf(library), (db) => db.prepare("select name from sqlite_master").all());
  assert.deepStrictEqual(tables, []);

  const again = cli(library, "promote", id);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(bookRows(indexOf(library), "harbour-log"), 3);
  assert.deepStrictEqual(stateOf(indexOf(library)).counts, [3, 3, 3]);
  assertListed(library, id, "done", "live");
});

test("a promote killed before the job is marked is finished by the next command", async (t) => {
  const library = await copyOf(t, template.dir);
  const old = stateOf(indexOf(library));
  const catalog = () => readFileSync(join(library, "catalog.json"), "utf8");
  assert.doesNotMatch(catalog(), /"harbour-log"/);

  assertKilled(killedAt(library, "promote:before-done", "promote", first));
  assert.equal(bookRows(indexOf(library), "harbour-log"), 4);
  assert.notEqual(stateOf(indexOf(library)).changeId, old.changeId);
  assert.equal(jobOf(library, first).state, "review");
  assert.match(catalog(), /"harbour-log"/);
  assert.deepStrictEqual(
    readdirSync(join(library, "tmp")).filter((name) => name.startsWith(`guard-${first}.sqlite`)),
    [],
  );

  assertListed(library, first, "done", "live");
  assert.equal(jobOf(library, first).state, "done");
  const again = cli(library, "promote", first);
  assert.equal(again.status, 1, again.stdout);
  assert.match(again.stderr, /is live already/);
});

test("a catalog file that cannot be written does not fail a promote", async (t) => {
  const library = await copyOf(t, template.dir);
  // A folder with a file in it where the catalog file goes, so no write and no rename can take its place.
  const file = join(library, "catalog.json");
  rmSync(file, { force: true });
  mkdirSync(file);
  writeFileSync(join(file, "keeper.txt"), "The keeper leaves this note so that the folder is not empty.\n");

  const promoted = cli(library, "promote", first);
  assert.equal(promoted.status, 0, promoted.stderr);
  assert.match(promoted.stdout, /^catalog\.json could not be written/m);
  assert.match(promoted.stdout, /^promoted: harbour-log, 4 chunks/m);
  assert.equal(jobOf(library, first).state, "done");
  assert.equal(bookRows(indexOf(library), "harbour-log"), 4);
  assertListed(library, first, "done", "live");
});

test("throwing one job away leaves the other jobs whole", async (t) => {
  const library = await copyOf(t, template.dir);
  const folderOf = (id: string) => join(library, "jobs", id);
  const thrown = cli(library, "discard", first);
  assert.equal(thrown.status, 0, thrown.stderr);
  assert.equal(existsSync(folderOf(first)), false);
  assert.equal(existsSync(guardOf(library, first)), false);
  assert.ok(existsSync(folderOf(second)), "the folder of the other job is gone");
  assert.ok(existsSync(guardOf(library, second)), "the guard copy of the other job is gone");

  const promoted = cli(library, "promote", second);
  assert.equal(promoted.status, 0, promoted.stderr);
  assert.equal(bookRows(indexOf(library), "quarry-log"), 3);
  assertListed(library, second, "done", "live");
});

test("promoteJob asks for no marker once the guard has measured the job, and refuses an index that is a link", async (t) => {
  const library = await copyOf(t, template.dir);

  // The library loses its marker, as a library of real books has none. The guard result of the job is of
  // this state of the index, so nothing is embedded and the source goes live.
  const direct = spawnSync(process.execPath, [WITHOUT_MARKER, second], { encoding: "utf8", env: envOf(library) });
  assert.equal(direct.status, 0, direct.stdout + direct.stderr);
  assert.match(direct.stdout, /^guard: 0 blocks, 0 warnings, /m);
  assert.equal(existsSync(join(library, ".fixture-library")), false);
  writeFileSync(join(library, ".fixture-library"), "");
  assert.equal(bookRows(indexOf(library), "quarry-log"), 3);
  assert.equal(jobOf(library, second).state, "done");
  assert.equal(jobOf(library, first).state, "review");

  const elsewhere = await makeTempLibrary();
  t.after(elsewhere.remove);
  const target = join(elsewhere.dir, "books.sqlite");
  // A rename takes only the main file, so no row may still sit in a WAL file.
  assert.equal(existsSync(`${indexOf(library)}-wal`), false);
  renameSync(indexOf(library), target);
  try {
    symlinkSync(target, indexOf(library), "file");
  } catch (error) {
    // Windows lets only some accounts make a link.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.diagnostic("this account cannot make a link, so the link was not checked");
  }
  const bytes = readFileSync(target);
  const linked = cli(library, "promote", first);
  assert.equal(linked.status, 1, linked.stdout);
  assert.match(linked.stderr, /books\.sqlite is a link, so promote stays closed/);
  assert.ok(readFileSync(target).equals(bytes), "the index of the other folder has changed");

  // A link that leads nowhere yet would let promote make its new index in the other folder.
  rmSync(target);
  const dangling = cli(library, "promote", first);
  assert.equal(dangling.status, 1, dangling.stdout);
  assert.match(dangling.stderr, /books\.sqlite is a link, so promote stays closed/);
  assert.equal(existsSync(target), false);
});

test("the promote of an experiment refuses a chunk folder that is a link", async (t) => {
  const library = await copyOf(t, template.dir);
  const elsewhere = await makeTempLibrary();
  t.after(elsewhere.remove);
  const target = join(elsewhere.dir, "chunks");
  renameSync(join(library, "chunks"), target);
  try {
    symlinkSync(target, join(library, "chunks"), "dir");
  } catch (error) {
    // Windows lets only some accounts make a link.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.diagnostic("this account cannot make a link, so the link was not checked");
  }
  // Asked before the experiment is even looked for, because its promote would replace files in that folder.
  const result = cli(library, "experiment", "promote", randomUUID());
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /chunks is a link, so promote stays closed and nothing was changed\n$/);
});
