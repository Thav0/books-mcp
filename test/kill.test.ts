// A run that is killed at any of its steps leaves a library that works, and the same command can be run
// again. The process kills itself at a named point of src/failpoint.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { readCatalog, readSeed } from "../src/catalog.ts";
import { buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";
import {
  assertKilled,
  backUp,
  changeIndex,
  cli,
  copyOf,
  envOf,
  frozenServer,
  holdFile,
  indexOf,
  inspect,
  integrityOf,
  journalModeOf,
  killedAt,
  printed,
  rankings,
  ROOT,
  stateOf,
} from "./helpers/library-commands.ts";

// The state of a migrated library. The change id is random, so it is not part of it.
function endState(library: string) {
  const { state, counts } = stateOf(indexOf(library));
  return {
    state,
    counts,
    journalMode: inspect(indexOf(library), journalModeOf),
    catalog: inspect(indexOf(library), readCatalog),
    exported: readSeed(join(library, "catalog.json")),
    rankings: rankings(library),
  };
}

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
let neverKilled: ReturnType<typeof endState>;
before(async () => {
  template = await makeTempLibrary();
  await buildLegacyLibrary(template.dir);
  const reference = await makeTempLibrary();
  try {
    await buildLegacyLibrary(reference.dir);
    printed(reference.dir, "src/cli.ts", "migrate");
    neverKilled = endState(reference.dir);
  } finally {
    await reference.remove();
  }
});
after(() => template.remove());

for (const [point, journalMode] of [
  ["migrate:after-backup", "delete"],
  ["migrate:after-wal", "wal"],
  ["migrate:in-transaction", "wal"],
] as const) {
  test(`migrate killed at ${point} leaves a library that works, and the next run finishes`, async (t) => {
    const library = await copyOf(t, template.dir);
    const server = await frozenServer(t, library);
    const answer = await server.search();

    assertKilled(killedAt(library, point, "migrate"));
    assert.equal(stateOf(indexOf(library)).state, "legacy");
    assert.equal(inspect(indexOf(library), journalModeOf), journalMode);
    assert.equal(readdirSync(join(library, "backups")).length, 1);
    assert.deepStrictEqual(await server.search(), answer);

    printed(library, "src/cli.ts", "migrate");
    assert.deepStrictEqual(endState(library), neverKilled);
    assert.deepStrictEqual(await server.search(), answer);
    // The second run made its own backup, from an index that may be in WAL mode, and left no side file.
    const backups = readdirSync(join(library, "backups"));
    assert.equal(backups.length, 2);
    assert.deepStrictEqual(backups.filter((name) => !name.endsWith(".sqlite")), []);
    await server.close();
  });
}

const sizeOf = (file: string) => (existsSync(file) ? statSync(file).size : 0);

for (const point of ["restore:after-prepare", "restore:mid-replace"]) {
  test(`restore killed at ${point} leaves the live index as it was, and the next run finishes`, async (t) => {
    const library = await copyOf(t, template.dir);
    printed(library, "src/cli.ts", "migrate");
    const first = rankings(library);
    const name = backUp(library);
    changeIndex(library);
    const changed = { ...stateOf(indexOf(library)), rankings: rankings(library) };
    const holder = await holdFile(t, "read", indexOf(library));
    const wal = `${indexOf(library)}-wal`;
    const walBefore = sizeOf(wal);

    const result = killedAt(library, point, "restore", name);
    assertKilled(result);
    assert.doesNotMatch(result.stdout, /^restored:/m);
    assert.ok(readdirSync(join(library, "tmp")).some((file) => /^restore-.*\.sqlite$/.test(file)));
    // In the middle of the write, pages of the copy are on disk and no commit is.
    if (point === "restore:mid-replace") assert.ok(sizeOf(wal) > walBefore, `${sizeOf(wal)} bytes`);
    else assert.equal(sizeOf(wal), walBefore);

    assert.deepStrictEqual({ ...stateOf(indexOf(library)), rankings: rankings(library) }, changed);
    assert.equal(inspect(indexOf(library), integrityOf), "ok");
    assert.deepStrictEqual(await holder.counts(), changed.counts);

    const again = cli(library, "restore", name);
    assert.equal(again.status, 0, again.stderr);
    assert.deepStrictEqual(rankings(library), first);
    assert.equal(stateOf(indexOf(library)).state, "current");
    assert.deepStrictEqual(await holder.counts(), stateOf(indexOf(library)).counts);
    assert.deepStrictEqual(readdirSync(join(library, "tmp")), []);
    await holder.stop();
  });
}

test("failpoint does nothing on a library without the fixture marker", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  const url = JSON.stringify(pathToFileURL(join(ROOT, "src/failpoint.ts")).href);
  const code = `const { failpoint } = await import(${url}); failpoint("here"); console.log("alive");`;
  // Started without the test setup, which refuses a library without the marker.
  const reach = () =>
    spawnSync(process.execPath, ["--input-type=module", "--eval", code], {
      encoding: "utf8",
      env: envOf(library.dir, { BOOKS_MCP_FAIL_AT: "here" }),
    });

  const unmarked = reach();
  assert.equal(unmarked.status, 0, unmarked.stderr);
  assert.equal(unmarked.stdout, "alive\n");

  writeFileSync(join(library.dir, ".fixture-library"), "");
  assertKilled(reach());
});
