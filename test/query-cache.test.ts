// The query vector cache: what makes it embed again, what it does with a broken row, and that a file it
// cannot write never fails a search.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import type { Embedder } from "../src/embedding.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { openAppDatabase, openDatabase } = await import("../src/db.ts");
const { DIMENSIONS, EMBED_DEVICE, getEmbedder } = await import("../src/embedding.ts");
const { cachedQueryEmbedder } = await import("../src/quality/cache.ts");
const { runEval } = await import("../src/quality/eval.ts");
const { readGolden } = await import("../src/quality/golden.ts");

after(() => library.remove());

const fileOf = (name: string) => join(library.dir, `${name}.sqlite`);
const bytes = (vector: Float32Array) => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
const fresh = async (query: string) => bytes(await getEmbedder().embedQuery(query));

function appDb(t: TestContext, name: string) {
  const db = openAppDatabase(fileOf(name));
  t.after(() => db.close());
  return db;
}

// The fake embedder, with other parts of its profile when a test asks for them.
function changed({ packageVersion, ...profile }: Partial<Embedder["profile"]> & { packageVersion?: string }): Embedder {
  const base = getEmbedder();
  return { ...base, packageVersion: packageVersion ?? base.packageVersion, profile: { ...base.profile, ...profile } };
}

test("a second eval with the same vectors embeds nothing and gives the same result", async (t) => {
  const index = openDatabase({ readOnly: true });
  t.after(() => index.close());
  const app = appDb(t, "eval");
  const first = cachedQueryEmbedder(app);
  const result = await runEval(index, readGolden(), { embed: first.embed });
  // The hybrid search of a question finds the vector that the vector search made.
  assert.deepEqual([first.misses(), first.hits()], [12, 12]);

  const second = cachedQueryEmbedder(app);
  const again = await runEval(index, readGolden(), { embed: second.embed });
  assert.deepEqual([second.misses(), second.hits()], [0, 24]);
  assert.deepStrictEqual(again, result);
  assert.deepStrictEqual(await runEval(index, readGolden()), result);
});

test("a cached vector is byte for byte the fresh one", async (t) => {
  const app = appDb(t, "bytes");
  // A vector that is a view into a longer buffer, so only its own bytes may be stored.
  const base = getEmbedder();
  const view: Embedder = {
    ...base,
    async embedQuery(text) {
      const padded = new Float32Array(DIMENSIONS + 2).fill(7);
      padded.set(await base.embedQuery(text), 1);
      return padded.subarray(1, DIMENSIONS + 1);
    },
  };
  const cache = cachedQueryEmbedder(app, view);
  await cache.embed("hawser splice bollard");
  const cached = await cache.embed("hawser splice bollard");
  assert.equal(cache.hits(), 1);
  assert.equal(cached.length, DIMENSIONS);
  assert.deepStrictEqual(bytes(cached), await fresh("hawser splice bollard"));
});

test("the key holds the text, the whole profile, the device and the package version", async (t) => {
  const app = appDb(t, "key");
  await cachedQueryEmbedder(app).embed("lantern wick");
  const { profile, packageVersion } = getEmbedder();
  const parts = [profile.model, profile.dtype, profile.dims, profile.queryPrefix, EMBED_DEVICE, packageVersion];
  const key = createHash("sha256").update(JSON.stringify([...parts, "lantern wick"])).digest("hex");
  assert.deepEqual(app.prepare("select key from query_vectors").all().map((row) => row.key), [key]);
});

test("another package version, model, dtype, size or query prefix embeds every query again", async (t) => {
  const app = appDb(t, "profile");
  const embedded = async (embedder: Embedder) => {
    const cache = cachedQueryEmbedder(app, embedder);
    for (const query of ["lantern wick", "hawser splice"]) await cache.embed(query);
    return cache.misses();
  };
  assert.equal(await embedded(getEmbedder()), 2);
  assert.equal(await embedded(getEmbedder()), 0);
  for (const change of [{ packageVersion: "fake-2" }, { model: "other" }, { dtype: "fp32" }, { queryPrefix: "q: " }, { dims: 384 }]) {
    assert.equal(await embedded(changed(change)), 2, JSON.stringify(change));
  }
  assert.equal(await embedded(getEmbedder()), 0);
});

test("a row of the wrong size is embedded and written again", async (t) => {
  const app = appDb(t, "broken");
  await cachedQueryEmbedder(app).embed("lantern wick");
  app.prepare("update query_vectors set vector = ?").run(new Uint8Array(8));

  const cache = cachedQueryEmbedder(app);
  assert.deepStrictEqual(bytes(await cache.embed("lantern wick")), await fresh("lantern wick"));
  assert.deepEqual([cache.misses(), cache.hits()], [1, 0]);
  const row = app.prepare("select length(vector) as size from query_vectors").get();
  assert.equal(row!.size, DIMENSIONS * Float32Array.BYTES_PER_ELEMENT);
});

test("a database that cannot be written still gives vectors", async (t) => {
  openAppDatabase(fileOf("closed")).close();
  const readOnly = new DatabaseSync(fileOf("closed"), { readOnly: true });
  t.after(() => readOnly.close());
  const cache = cachedQueryEmbedder(readOnly);
  assert.deepStrictEqual(bytes(await cache.embed("lantern wick")), await fresh("lantern wick"));
  await cache.embed("lantern wick");
  assert.deepEqual([cache.misses(), cache.hits()], [2, 0]);
});

test("a database that another process holds still gives vectors", async (t) => {
  // No wait for the lock, or each call would take the whole busy timeout.
  const app = openAppDatabase(fileOf("held"), 0);
  const holder = new DatabaseSync(fileOf("held"));
  t.after(() => {
    holder.close();
    app.close();
  });
  holder.exec("begin exclusive");
  const cache = cachedQueryEmbedder(app);
  assert.deepStrictEqual(bytes(await cache.embed("lantern wick")), await fresh("lantern wick"));
  assert.equal(cache.misses(), 1);
});
