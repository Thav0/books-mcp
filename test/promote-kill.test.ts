// `promote` under kills, beside a second promote, twelve times in a row, and with the writer lock taken.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { buildFixtureLibrary, buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";
import {
  assertKilled,
  cli,
  copyOf,
  envOf,
  holdFile,
  indexOf,
  inspect,
  integrityOf,
  killedAt,
  printed,
  rankings,
  stateOf,
} from "./helpers/library-commands.ts";
import { bookRows, guardOf, importToReview, jobOf, recordOf, startCli } from "./helpers/promote-commands.ts";

const TWO_PROMOTES = join(import.meta.dirname, "helpers", "two-promotes.ts");

type Waiting = { id: string; slug: string; chunks: number };
type State = ReturnType<typeof stateOf>;

// A migrated library with two jobs in review. Each test works on its own copy of it.
let template: Awaited<ReturnType<typeof makeTempLibrary>>;
let first: Waiting;
let second: Waiting;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
  const waiting = (slug: string, chunks: number) => ({ slug, chunks, id: importToReview(template.dir, slug, chunks) });
  first = waiting("harbour-log", 4);
  second = waiting("quarry-log", 3);
});
after(() => template.remove());

const backupsOf = (library: string) => readdirSync(join(library, "backups"));
const automaticBackupsOf = (library: string) => backupsOf(library).filter((name) => !name.startsWith("migrate-"));
const writerLockOf = (library: string) => join(library, "db", "writer.lock");
const grown = (counts: number[], by: number) => counts.map((n) => n + by);

for (const point of ["promote:after-backup", "load:in-transaction"]) {
  test(`promote killed at ${point} leaves the live index as it was, and the next promote goes through`, async (t) => {
    const library = await copyOf(t, template.dir);
    const stateNow = () => ({ ...stateOf(indexOf(library)), rankings: rankings(library) });
    const old = stateNow();
    const holder = await holdFile(t, "read", indexOf(library));

    assertKilled(killedAt(library, point, "promote", first.id));
    // Both points come after the backup, so the run got as far as its point.
    assert.equal(automaticBackupsOf(library).length, 1);
    assert.deepStrictEqual(stateNow(), old);
    assert.equal(inspect(indexOf(library), integrityOf), "ok");
    assert.deepStrictEqual(await holder.counts(), old.counts);
    assert.equal(jobOf(library, first.id).state, "review");

    const again = cli(library, "promote", first.id);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(bookRows(indexOf(library), first.slug), first.chunks);
    assert.deepStrictEqual(stateOf(indexOf(library)).counts, grown(old.counts, first.chunks));
    assert.deepStrictEqual(await holder.counts(), grown(old.counts, first.chunks));
    assert.equal(jobOf(library, first.id).state, "done");
    await holder.stop();
  });
}

test("promote killed at promote:after-commit left the source live, and jobs records it", async (t) => {
  const library = await copyOf(t, template.dir);
  const old = stateOf(indexOf(library));
  const holder = await holdFile(t, "read", indexOf(library));

  assertKilled(killedAt(library, "promote:after-commit", "promote", first.id));
  const committed = stateOf(indexOf(library));
  assert.notEqual(committed.changeId, old.changeId);
  assert.deepStrictEqual(committed.counts, grown(old.counts, first.chunks));
  assert.equal(bookRows(indexOf(library), first.slug), first.chunks);
  assert.equal(inspect(indexOf(library), integrityOf), "ok");
  assert.deepStrictEqual(await holder.counts(), committed.counts);
  // The kill came before the job row and the guard copy were touched.
  assert.equal(jobOf(library, first.id).state, "review");
  assert.ok(existsSync(guardOf(library, first.id)));

  const jobs = printed(library, "src/cli.ts", "jobs");
  assert.match(jobs, new RegExp(`^${first.id}  ${first.slug}  product  done  \\S+  \\S+  live$`, "m"));
  assert.equal(existsSync(guardOf(library, first.id)), false);
  assert.equal(jobOf(library, first.id).state, "done");

  const discard = cli(library, "discard", first.id);
  assert.equal(discard.status, 1, discard.stdout);
  assert.match(discard.stderr, /is live/);
  assert.equal(jobOf(library, first.id).state, "done");
  assert.ok(existsSync(join(library, "jobs", first.id)));
  assert.deepStrictEqual(stateOf(indexOf(library)), committed);
  await holder.stop();
});

function assertBothLive(library: string, old: State): void {
  assert.deepStrictEqual(stateOf(indexOf(library)).counts, grown(old.counts, first.chunks + second.chunks));
  for (const job of [first, second]) {
    assert.equal(bookRows(indexOf(library), job.slug), job.chunks);
    assert.equal(jobOf(library, job.id).state, "done");
    assert.equal(existsSync(guardOf(library, job.id)), false);
  }
  assert.equal(inspect(indexOf(library), integrityOf), "ok");
}

// The promote that came second had to stage its job again, on the index that the other one left.
function assertStagedOnTheOther(library: string, old: State, logs: string[]): void {
  const again = logs.map((log) => /^staged again/m.test(log));
  assert.equal(again.filter(Boolean).length, 1, logs.join("\n"));
  const later = again.indexOf(true);
  const [earlierJob, laterJob] = later === 0 ? [second, first] : [first, second];
  // The backup of the later promote is the index as the earlier one left it.
  const name = /^backup made: (\S+)$/m.exec(logs[later]!)?.[1];
  assert.ok(name, logs[later]);
  const left = join(library, "backups", name);
  assert.equal(bookRows(left, earlierJob.slug), earlierJob.chunks);
  assert.equal(bookRows(left, laterJob.slug), 0);
  assert.equal(recordOf(library, laterJob.id).baseChangeId, stateOf(left).changeId);
  assert.equal(recordOf(library, earlierJob.id).baseChangeId, old.changeId);
}

test("two promotes started together from two processes both go through", async (t) => {
  const library = await copyOf(t, template.dir);
  const old = stateOf(indexOf(library));
  const runs = await Promise.all([first, second].map((job) => startCli(t, library, ["promote", job.id]).done));
  for (const run of runs) assert.equal(run.status, 0, run.stderr);
  assertBothLive(library, old);
  assertStagedOnTheOther(
    library,
    old,
    runs.map((run) => run.stdout),
  );
});

test("a second promote in the same process waits for the first one and is not refused", async (t) => {
  const library = await copyOf(t, template.dir);
  const old = stateOf(indexOf(library));
  const run = spawnSync(process.execPath, [TWO_PROMOTES, first.id, second.id], {
    encoding: "utf8",
    env: envOf(library),
    timeout: 90_000,
  });
  assert.equal(run.status, 0, run.stderr);
  const calls = JSON.parse(run.stdout) as { error: string | null; log: string[] }[];
  assert.deepStrictEqual(
    calls.map((call) => call.error),
    [null, null],
  );
  // The first call takes the lock before the second one starts, so the second one found it taken.
  assert.match(calls[1]!.log.join("\n"), /^staged again/m);
  assertBothLive(library, old);
  assertStagedOnTheOther(
    library,
    old,
    calls.map((call) => call.log.join("\n")),
  );
});

// The list that `restore` without a name prints, oldest first.
function listedBackups(library: string) {
  const result = cli(library, "restore");
  return [...result.stdout.matchAll(/^(\S+\.sqlite) {2}(automatic|migrate) /gm)].map(([, name, kind]) => ({
    name: name!,
    kind: kind!,
  }));
}

test("twelve promotes in a row keep the migrate backup and ten automatic backups", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  await buildLegacyLibrary(library.dir);
  printed(library.dir, "src/cli.ts", "migrate");
  const migrated = listedBackups(library.dir);
  assert.deepStrictEqual(
    migrated.map((backup) => backup.kind),
    ["migrate"],
  );

  const slugs = Array.from({ length: 12 }, (_, i) => `note-${String(i + 1).padStart(2, "0")}`);
  for (const slug of slugs) {
    printed(library.dir, "src/cli.ts", "promote", importToReview(library.dir, slug, 2));
  }

  const backups = listedBackups(library.dir);
  assert.deepStrictEqual(
    backups.filter((backup) => backup.kind === "migrate"),
    migrated,
  );
  assert.ok(backupsOf(library.dir).includes(migrated[0]!.name));
  const automatic = backups.filter((backup) => backup.kind === "automatic");
  assert.equal(automatic.length, 10);
  const notesIn = (file: string) =>
    inspect(file, (db) =>
      db.prepare("select distinct book from chunks where book like 'note-%' order by book").all(),
    ).map((row) => (row as { book: string }).book);
  assert.deepStrictEqual(notesIn(join(library.dir, "backups", automatic.at(-1)!.name)), slugs.slice(0, 11));
  assert.deepStrictEqual(notesIn(indexOf(library.dir)), slugs);
});

test("a promote waits for the writer lock and goes through when it is free", async (t) => {
  const library = await copyOf(t, template.dir);
  const old = stateOf(indexOf(library));
  const holder = await holdFile(t, "lock", writerLockOf(library));
  const promote = startCli(t, library, ["promote", first.id]);
  await sleep(1500);
  assert.equal(promote.child.exitCode, null, "the promote did not wait");
  assert.deepStrictEqual(stateOf(indexOf(library)), old);
  await holder.stop();

  const run = await promote.done;
  assert.equal(run.status, 0, run.stderr);
  assert.equal(bookRows(indexOf(library), first.slug), first.chunks);
  assert.equal(jobOf(library, first.id).state, "done");
});

test("a promote that never gets the writer lock stops with its line and writes nothing", async (t) => {
  const library = await copyOf(t, template.dir);
  const everything = () => ({
    index: stateOf(indexOf(library)),
    backups: backupsOf(library),
    tmp: readdirSync(join(library, "tmp")).sort(),
    record: recordOf(library, first.id),
    job: jobOf(library, first.id),
  });
  const old = everything();
  const holder = await holdFile(t, "lock", writerLockOf(library));

  const startedAt = performance.now();
  const run = await startCli(t, library, ["promote", first.id], { BOOKS_MCP_LOCK_WAIT_MS: "600" }).done;
  const waited = performance.now() - startedAt;

  assert.equal(run.status, 1, run.stdout);
  assert.equal(run.stdout, "");
  assert.equal(
    run.stderr,
    `another process is writing to the library (${writerLockOf(library)} is locked). Wait until it ends, then run this again.\n`,
  );
  // Far under the 60 seconds of a real promote, and not under the time that the test asked for.
  assert.ok(waited >= 600 && waited < 30_000, `${Math.round(waited)} ms`);
  assert.deepStrictEqual(everything(), old);
  await holder.stop();
});
