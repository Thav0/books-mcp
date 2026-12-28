// `node src/cli.ts backup`, the list of backups and which of them are deleted. Each case runs on a
// library of its own.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { buildFixtureLibrary, buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";
import {
  backUp,
  cli,
  copyOf,
  envOf,
  holdFile,
  indexOf,
  inspect,
  integrityOf,
  printed,
  ROOT,
  stateOf,
} from "./helpers/library-commands.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

// The files of the backups folder, without the one that migrate made for the template.
const automatic = (library: string) =>
  readdirSync(join(library, "backups")).filter((name) => !name.startsWith("migrate-"));

test("backup makes a checked copy, and uses it again while nothing changed", async (t) => {
  const library = await copyOf(t, template.dir);
  const live = stateOf(indexOf(library));

  const name = backUp(library);
  assert.match(name, new RegExp(`^\\d{8}-\\d{6}-${live.changeId}\\.sqlite$`));
  const file = join(library, "backups", name);
  assert.equal(inspect(file, integrityOf), "ok");
  assert.deepStrictEqual(stateOf(file), live);

  const again = cli(library, "backup");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, `backup used again, the index has not changed: ${name}\n`);
  // Also no side file of a database is left beside the copy.
  assert.deepStrictEqual(automatic(library), [name]);

  printed(library, "src/ingest/embed.ts");
  const newer = backUp(library);
  assert.notEqual(newer, name);
  assert.ok(newer.endsWith(`-${stateOf(indexOf(library)).changeId}.sqlite`), newer);
  assert.equal(automatic(library).length, 2);
});

test("a backup is not used again after the embed script of before the catalog changed the rows", async (t) => {
  const library = await copyOf(t, template.dir);
  const first = backUp(library);
  const { changeId } = stateOf(indexOf(library));

  // That script writes chunks and does not move the change id, so the id alone would call the copy current.
  const file = join(library, "markdown", "inspired.md");
  writeFileSync(file, readFileSync(file, "utf8").split("\n\n").slice(0, 5).join("\n\n"));
  printed(library, "src/ingest/chunk.ts", "inspired");
  printed(library, "test/old-server/embed.ts", "inspired");
  assert.equal(stateOf(indexOf(library)).changeId, changeId);

  const result = cli(library, "backup");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^backup made: /);
  // The new copy is the one that is used again now, also when both were made within one second.
  const second = backUp(library);
  assert.notEqual(second, first);
  assert.deepStrictEqual(stateOf(join(library, "backups", second)), stateOf(indexOf(library)));
  assert.deepStrictEqual(automatic(library).sort(), [first, second].sort());
});

test("backup removes the copy that a killed run left unfinished, and no other file", async (t) => {
  const library = await copyOf(t, template.dir);
  const unfinished = "20200101-000000-legacy.sqlite.00000000-0000-4000-8000-000000000000.tmp";
  const owners = "notes.sqlite.tmp";
  writeFileSync(join(library, "backups", unfinished), "half a copy");
  writeFileSync(join(library, "backups", owners), "kept");

  backUp(library);
  const names = readdirSync(join(library, "backups"));
  assert.ok(!names.includes(unfinished), names.join());
  assert.ok(names.includes(owners), names.join());
});

test("two backups of a legacy index are two files, also within one second", async (t) => {
  const source = await makeTempLibrary();
  t.after(source.remove);
  await buildLegacyLibrary(source.dir);

  const names = [backUp(source.dir), backUp(source.dir)];
  for (const name of names) assert.match(name, /^\d{8}-\d{6}-legacy(-2)?\.sqlite$/);
  assert.notEqual(names[0], names[1]);
  assert.deepStrictEqual(readdirSync(join(source.dir, "backups")).sort(), [...names].sort());
});

test("a copy that fails its check is deleted", async (t) => {
  const library = await copyOf(t, template.dir);
  // The index of the books says it is on another column than the one it holds, which only the check sees.
  const db = new DatabaseSync(indexOf(library), { defensive: false });
  db.exec("pragma writable_schema = on");
  db.exec("update sqlite_master set sql = 'create index chunks_book on chunks(tokens)' where name = 'chunks_book'");
  db.close();
  const kept = readdirSync(join(library, "backups"));

  const result = cli(library, "backup");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /failed its check, so it was deleted/);
  assert.deepStrictEqual(readdirSync(join(library, "backups")), kept);
});

test("backup works while a second process holds the index open", async (t) => {
  const library = await copyOf(t, template.dir);
  const holder = await holdFile(t, "read", indexOf(library));
  const name = backUp(library);
  assert.deepStrictEqual(stateOf(join(library, "backups", name)), stateOf(indexOf(library)));
  await holder.stop();
});

test("backup stops while a writer holds the lock, and on a library with no index", async (t) => {
  const library = await copyOf(t, template.dir);
  const writer = await holdFile(t, "lock", join(library, "db", "writer.lock"));
  const locked = cli(library, "backup");
  assert.equal(locked.status, 1, locked.stdout);
  assert.match(locked.stderr, /another process is writing to the library/);
  assert.deepStrictEqual(automatic(library), []);
  await writer.stop();

  const empty = await makeTempLibrary();
  t.after(empty.remove);
  writeFileSync(join(empty.dir, ".fixture-library"), "");
  const result = cli(empty.dir, "backup");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /there is no index to back up/);
  assert.equal(existsSync(indexOf(empty.dir)), false);
});

test("pruneBackups deletes the oldest automatic backups beyond ten and nothing else", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  mkdirSync(join(library.dir, "backups"));
  const two = (n: number) => String(n).padStart(2, "0");
  const names = Array.from({ length: 12 }, (_, i) => {
    const id = i === 0 ? "legacy" : `00000000-0000-4000-8000-0000000000${two(i)}`;
    return `202001${two(i + 1)}-120000-${id}.sqlite`;
  });
  // Older than every automatic backup, and one of them has a name close to theirs.
  const others = ["migrate-19990101-000000.sqlite", "19990101-000000-notes.sqlite"];
  for (const name of [...names, ...others]) writeFileSync(join(library.dir, "backups", name), "");

  const url = JSON.stringify(pathToFileURL(join(ROOT, "src/backup.ts")).href);
  const code = `const { pruneBackups } = await import(${url}); console.log(JSON.stringify(pruneBackups()));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", code], {
    encoding: "utf8",
    env: envOf(library.dir),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), names.slice(0, 2));
  assert.deepStrictEqual(readdirSync(join(library.dir, "backups")).sort(), [...names.slice(2), ...others].sort());
});

test("restore with no name prints the usage and the list of backups", async (t: TestContext) => {
  const library = await copyOf(t, template.dir);
  const name = backUp(library);

  const result = cli(library, "restore");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /node src\/cli\.ts restore <name>/);
  const [first, second, ...rest] = result.stdout.trimEnd().split("\n");
  assert.match(first!, /^migrate-\d{8}-\d{6}\.sqlite {2}migrate {2}\d+\.\d MB$/);
  assert.match(second!, new RegExp(`^${name} {2}automatic {2}\\d+\\.\\d MB$`));
  assert.deepStrictEqual(rest, []);
});
