// `node src/cli.ts restore <name>` as a person runs it. Each case runs on a library of its own.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { readCatalog, readSeed } from "../src/catalog.ts";
import { buildLegacyLibrary, FIXTURE_SOURCES, makeTempLibrary } from "./fixtures/library.ts";
import {
  backUp,
  changeIndex,
  cli,
  copyOf,
  holdFile,
  indexOf,
  inspect,
  journalModeOf,
  printed,
  rankings,
  stateOf,
} from "./helpers/library-commands.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildLegacyLibrary(template.dir);
});
after(() => template.remove());

async function migrated(t: TestContext): Promise<string> {
  const library = await copyOf(t, template.dir);
  printed(library, "src/cli.ts", "migrate");
  return library;
}

test("restore brings back the rankings of a backup while a second process holds the index", async (t) => {
  const library = await migrated(t);
  const first = rankings(library);
  const name = backUp(library);
  const old = stateOf(indexOf(library));

  changeIndex(library);
  assert.notDeepStrictEqual(rankings(library), first);
  const changed = stateOf(indexOf(library));
  rmSync(join(library, "catalog.json"));
  const holder = await holdFile(t, "read", indexOf(library));

  const result = cli(library, "restore", name);
  assert.equal(result.status, 0, result.stderr);
  const [made, ...steps] = result.stdout.trimEnd().split("\n");
  assert.match(made!, new RegExp(`^backup of the index as it is now: \\S+-${changed.changeId}\\.sqlite \\(made\\)$`));
  assert.deepStrictEqual(steps, [
    `prepared a copy of ${name}`,
    `restored: the live index holds the ${old.counts[0]} chunks of ${name}`,
    "old backups deleted: none",
  ]);

  const restored = stateOf(indexOf(library));
  assert.equal(restored.state, "current");
  assert.deepStrictEqual(restored.counts, old.counts);
  assert.ok(![old.changeId, changed.changeId].includes(restored.changeId), restored.changeId);
  assert.deepStrictEqual(await holder.counts(), old.counts);
  assert.deepStrictEqual(rankings(library), first);
  assert.deepStrictEqual(readSeed(join(library, "catalog.json")), inspect(indexOf(library), readCatalog));
  assert.deepStrictEqual(readdirSync(join(library, "tmp")), []);
  // The state before the restore can be brought back as well.
  const before = readdirSync(join(library, "backups")).find((file) => file.endsWith(`-${changed.changeId}.sqlite`));
  assert.deepStrictEqual(stateOf(join(library, "backups", before!)), changed);
  await holder.stop();
});

test("a backup that is older than the migration is restored with its catalog", async (t) => {
  const library = await copyOf(t, template.dir);
  const legacy = rankings(library);
  printed(library, "src/cli.ts", "migrate");
  changeIndex(library);
  assert.notDeepStrictEqual(rankings(library), legacy);
  const name = readdirSync(join(library, "backups")).find((file) => file.startsWith("migrate-"))!;
  const holder = await holdFile(t, "read", indexOf(library));

  const result = cli(library, "restore", name);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^prepared a copy of ${name} and made its catalog$`, "m"));
  inspect(indexOf(library), (db) => {
    const catalog = readCatalog(db);
    assert.equal(catalog.shelves.length, 7);
    assert.deepStrictEqual(catalog.sources.map((source) => source.slug).sort(), [...FIXTURE_SOURCES].sort());
    assert.equal(journalModeOf(db), "wal");
  });
  assert.equal(stateOf(indexOf(library)).state, "current");
  assert.deepStrictEqual(await holder.counts(), stateOf(indexOf(library)).counts);
  assert.deepStrictEqual(rankings(library), legacy);
  // The backup itself is only read, so it is still the index of before the migration.
  assert.equal(stateOf(join(library, "backups", name)).state, "legacy");
  await holder.stop();
});

test("the oldest of ten backups is restored before it is deleted", async (t) => {
  const library = await migrated(t);
  const first = rankings(library);
  const made = backUp(library);
  // The real backup becomes the oldest of ten, so that the backup of the restore is the eleventh.
  const oldest = made.replace(/^\d{8}-\d{6}/, "20200101-000000");
  renameSync(join(library, "backups", made), join(library, "backups", oldest));
  for (let day = 1; day <= 9; day++) {
    writeFileSync(join(library, "backups", `2020020${day}-000000-00000000-0000-4000-8000-00000000000${day}.sqlite`), "");
  }
  changeIndex(library);

  const result = cli(library, "restore", oldest);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^old backups deleted: ${oldest}$`, "m"));
  assert.deepStrictEqual(rankings(library), first);
  assert.equal(readdirSync(join(library, "backups")).filter((file) => !file.startsWith("migrate-")).length, 10);
});

test("an index that is gone is restored, and one that cannot be read is left to a person", async (t) => {
  const library = await migrated(t);
  const first = rankings(library);
  const name = backUp(library);
  const backups = readdirSync(join(library, "backups"));
  const removeIndex = () => {
    for (const file of readdirSync(join(library, "db"))) {
      if (file.startsWith("books.sqlite")) rmSync(join(library, "db", file));
    }
  };

  // Gone: there is nothing to save, so no backup of the index as it is now is needed.
  removeIndex();
  const gone = cli(library, "restore", name);
  assert.equal(gone.status, 0, gone.stderr);
  assert.match(gone.stdout, /^the index holds no chunk now, so no backup of it was made$/m);
  assert.deepStrictEqual(rankings(library), first);
  assert.equal(inspect(indexOf(library), journalModeOf), "wal");
  assert.deepStrictEqual(readdirSync(join(library, "backups")), backups);

  // No database at all: the command does not move or overwrite it. It says how a person gets past it.
  removeIndex();
  const noise = "this is no database ".repeat(500);
  writeFileSync(indexOf(library), noise);
  const unread = cli(library, "restore", name);
  assert.equal(unread.status, 1, unread.stdout);
  assert.match(unread.stderr, /^nothing was restored: the index cannot be read \(.*\)\. If the index is damaged, move .* away by hand and run this again\.$/m);
  assert.equal(readFileSync(indexOf(library), "utf8"), noise);
  assert.deepStrictEqual(readdirSync(join(library, "backups")), backups);

  // After the person moved it away, the same command works.
  removeIndex();
  assert.equal(cli(library, "restore", name).status, 0);
  assert.deepStrictEqual(rankings(library), first);
});

test("a restore that is refused changes nothing", async (t) => {
  const library = await migrated(t);
  const name = backUp(library);
  changeIndex(library);
  const newer = name.replace(/^\d{8}-\d{6}/, "20200101-000000");
  cpSync(join(library, "backups", name), join(library, "backups", newer));
  inspect(join(library, "backups", newer), (db) => db.exec("update meta set value = '3' where key = 'schema_version'"));

  const everything = () => ({
    index: createHash("sha256").update(readFileSync(indexOf(library))).digest("hex"),
    state: stateOf(indexOf(library)),
    catalog: readFileSync(join(library, "catalog.json"), "utf8"),
  });
  const unchanged = everything();
  const backups = readdirSync(join(library, "backups"));
  const refused = (argument: string, message: RegExp) => {
    const result = cli(library, "restore", argument);
    assert.equal(result.status, 1, argument);
    assert.match(result.stderr, message);
    assert.deepStrictEqual(everything(), unchanged, argument);
  };

  // A copy that a killed restore left behind. It may belong to a running one, so it needs the lock to go.
  // The tmp folder is shared, so a file of the owner whose name only starts the same way must stay.
  const left = "restore-00000000-0000-4000-8000-000000000000.sqlite";
  const owners = "restore-notes.txt";
  mkdirSync(join(library, "tmp"), { recursive: true });
  writeFileSync(join(library, "tmp", left), "left");
  writeFileSync(join(library, "tmp", owners), "kept");
  const holder = await holdFile(t, "lock", join(library, "db", "writer.lock"));
  refused(name, /another process is writing to the library/);
  assert.deepStrictEqual(readdirSync(join(library, "tmp")).sort(), [left, owners]);
  await holder.stop();

  // Each path leads to a file that is there, so only the rule about names refuses it.
  for (const argument of ["missing.sqlite", `../backups/${name}`, join(library, "backups", name)]) {
    refused(argument, /is not the name of a backup/);
  }
  assert.deepStrictEqual(readdirSync(join(library, "tmp")), [owners]);
  assert.deepStrictEqual(readdirSync(join(library, "backups")), backups);

  // This one is refused only after the live index got its backup.
  refused(newer, /a newer version made this backup/);
  assert.deepStrictEqual(readdirSync(join(library, "tmp")), [owners]);
});
