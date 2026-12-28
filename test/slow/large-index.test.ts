// Times on an index of 12,000 synthetic chunks. A time is only fair on a quiet machine, so `pnpm test` does
// not run this file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { addShelf, addSource, type Shelf } from "../../src/catalog.ts";
import { createCatalogTables, enableWal, openIndex } from "../../src/db.ts";
import { DIMENSIONS, getEmbedder } from "../../src/embedding.ts";
import { loadSource } from "../../src/pipeline/load.ts";
import { fillLargeIndex, makeTempLibrary } from "../fixtures/library.ts";
import { envOf, indexOf, inspect, ROOT, rowCounts } from "../helpers/library-commands.ts";
import { bookRows, importToReview, recordOf, startCli } from "../helpers/promote-commands.ts";

const HARBOUR: Omit<Shelf, "position"> = {
  id: "harbour",
  toolName: "search_harbour_knowledge",
  title: "Harbour",
  description: "Invented harbour notes",
  guarded: false,
};

// A folder as the stages leave it, with random vectors, for one source of the large index.
function writeFolder(dir: string, slug: string, count: number): void {
  mkdirSync(dir);
  const chunks = Array.from({ length: count }, (_, i) => ({
    id: `${slug}#new-${i}`,
    book: slug,
    headings: ["Bulk notes", `Page ${i + 1}`],
    text: `The keeper trims lantern wick number ${i} when the foghorn sounds. `.repeat(4),
    timestamp: null,
    tokens: 60,
  }));
  const data = chunks.map((chunk) => `${JSON.stringify(chunk)}\n`).join("");
  writeFileSync(join(dir, `${slug}.jsonl`), data);
  writeFileSync(join(dir, `${slug}.ids`), chunks.map((chunk) => `${chunk.id}\n`).join(""));
  const vectors = Float32Array.from({ length: count * DIMENSIONS }, (_, i) => Math.sin(i) / 20);
  writeFileSync(join(dir, `${slug}.f32`), new Uint8Array(vectors.buffer));
  const { profile, packageVersion } = getEmbedder();
  writeFileSync(
    join(dir, `${slug}.profile.json`),
    JSON.stringify({
      ...profile,
      batch: "one",
      device: "cpu",
      packageVersion,
      chunksSha256: createHash("sha256").update(data).digest("hex"),
      total: count,
      done: count,
    }),
  );
  writeFileSync(join(dir, "source.json"), JSON.stringify({ jobId: null, shelf: null }));
}

async function searchLoop(t: TestContext, library: string) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "..", "helpers", "search-loop.ts"), indexOf(library)], {
    stdio: ["pipe", "pipe", "inherit"],
    env: envOf(library),
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value!) as { slowest: number; states: number };
  await next();
  return {
    async stop() {
      child.stdin.end();
      const report = await next();
      await exited;
      return report;
    },
  };
}

test("replacing 1,000 of 12,000 chunks takes under a second, and a search beside it under 100 ms", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  await fillLargeIndex(library.dir, { chunks: 12000, books: 12 });
  const slugs = Array.from({ length: 12 }, (_, i) => `bulk-${String(i).padStart(2, "0")}`);
  const setup = openIndex(indexOf(library.dir));
  try {
    enableWal(setup);
    createCatalogTables(setup, getEmbedder().profile);
    addShelf(setup, HARBOUR);
    for (const slug of slugs) {
      const source = { slug, shelfId: "harbour", title: slug, shortTitle: slug, kind: "notes" as const };
      addSource(setup, { ...source, localOnly: true, licenceNote: null });
    }
  } finally {
    setup.close();
  }
  const folder = join(library.dir, "replacement");
  writeFolder(folder, "bulk-05", 1000);

  const reader = await searchLoop(t, library.dir);
  const db = openIndex(indexOf(library.dir));
  let loaded: { chunks: number; ms: number };
  try {
    loaded = loadSource(db, "bulk-05", folder);
  } finally {
    db.close();
  }
  const { slowest, states } = await reader.stop();
  t.diagnostic(`loadSource took ${Math.round(loaded.ms)} ms, the slowest search took ${Math.round(slowest)} ms`);

  assert.equal(loaded.chunks, 1000);
  assert.deepEqual(inspect(indexOf(library.dir), rowCounts), [12000, 12000, 12000]);
  assert.equal(bookRows(indexOf(library.dir), "bulk-05"), 1000);
  // The reader searched before and after the commit.
  assert.equal(states, 2);
  assert.ok(loaded.ms < 1000, `${loaded.ms} ms`);
  assert.ok(slowest < 100, `${slowest} ms`);
});

// The time of one backup of this index, in a process of its own. It runs after the promote and its search
// loop: a backup made before would be used again by the promote, which would then skip the copy.
function timeBackup(library: string): { ms: number; reused: boolean } {
  const url = JSON.stringify(pathToFileURL(join(ROOT, "src/backup.ts")).href);
  const code = `const { backupIndex } = await import(${url});
    const startedAt = performance.now();
    const { reused } = await backupIndex();
    console.log(JSON.stringify({ ms: performance.now() - startedAt, reused }));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "--eval", code], {
    encoding: "utf8",
    env: envOf(library),
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as { ms: number; reused: boolean };
}

test("promote of 1,000 of 12,000 chunks locks the index under a second, and a search beside it waits under 100 ms", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  await fillLargeIndex(library.dir, { chunks: 12000, books: 12 });
  const setup = openIndex(indexOf(library.dir));
  try {
    enableWal(setup);
    createCatalogTables(setup, getEmbedder().profile);
    addShelf(setup, HARBOUR);
    for (let i = 0; i < 12; i++) {
      const slug = `bulk-${String(i).padStart(2, "0")}`;
      const source = { slug, shelfId: "harbour", title: slug, shortTitle: slug, kind: "notes" as const };
      addSource(setup, { ...source, localOnly: true, licenceNote: null });
    }
  } finally {
    setup.close();
  }
  const id = importToReview(library.dir, "bulk-05", 1000, "harbour");
  assert.equal(recordOf(library.dir, id).chunks, 1000);

  const reader = await searchLoop(t, library.dir);
  const run = await startCli(t, library.dir, ["promote", id]).done;
  const { slowest, states } = await reader.stop();
  assert.equal(run.status, 0, run.stderr);
  const locked = Number(/^promoted: bulk-05, 1000 chunks, the index was locked for (\d+) ms$/m.exec(run.stdout)?.[1]);
  const backup = timeBackup(library.dir);
  t.diagnostic(
    `the index was locked for ${locked} ms, the slowest search took ${Math.round(slowest)} ms, one backup of the index took ${Math.round(backup.ms)} ms`,
  );

  assert.match(run.stdout, /^backup made: /m);
  assert.equal(backup.reused, false);
  assert.deepStrictEqual(inspect(indexOf(library.dir), rowCounts), [12000, 12000, 12000]);
  assert.equal(bookRows(indexOf(library.dir), "bulk-05"), 1000);
  assert.equal(states, 2);
  assert.ok(locked < 1000, `${locked} ms`);
  assert.ok(slowest < 100, `${slowest} ms`);
});
