import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import * as sqliteVec from "sqlite-vec";
import { getEmbedder, MODEL } from "../src/embedding.ts";
import { evalDirOf, isFixtureLibrary } from "../src/paths.ts";
import type { Chunk } from "../src/ingest/chunk.ts";
import {
  buildFixtureLibrary,
  fillLargeIndex,
  FIXTURE_SOURCES,
  makeTempLibrary,
  PLANNED_MISS,
  TRANSCRIPT_SOURCE,
} from "./fixtures/library.ts";

const ROOT = resolve(import.meta.dirname, "..");
const EMBEDDING = pathToFileURL(join(ROOT, "src/embedding.ts")).href;

type TempLibrary = Awaited<ReturnType<typeof makeTempLibrary>>;

function node(args: string[], env: Record<string, string>) {
  return spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });
}

// Runs a module given as text and returns the one line of JSON it prints.
function evaluate<T>(code: string, env: Record<string, string>): T {
  const result = node(["--input-type=module", "-e", code], env);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as T;
}

async function withTempLibrary(run: (dir: string) => Promise<void> | void): Promise<void> {
  const library = await makeTempLibrary();
  try {
    await run(library.dir);
  } finally {
    await library.remove();
  }
}

function readIndex<T>(dir: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, "db", "books.sqlite"), { allowExtension: true, readOnly: true });
  try {
    sqliteVec.load(db);
    return read(db);
  } finally {
    db.close();
  }
}

const rowCounts = (dir: string) =>
  readIndex(dir, (db) =>
    ["chunks", "chunks_vec", "chunks_fts"].map(
      (table) => (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n,
    ),
  );

async function readChunks(dir: string, slug: string): Promise<Chunk[]> {
  const lines = (await readFile(join(dir, "chunks", `${slug}.jsonl`), "utf8")).split("\n").filter(Boolean);
  return lines.map((line) => JSON.parse(line) as Chunk);
}

describe("a built fixture library", () => {
  let first: TempLibrary;
  let second: TempLibrary;

  before(async () => {
    first = await makeTempLibrary();
    second = await makeTempLibrary();
    await buildFixtureLibrary(first.dir);
    await buildFixtureLibrary(second.dir);
  });

  after(async () => {
    await first?.remove();
    await second?.remove();
  });

  test("has the marker, 6 sources and one index row for each chunk", async () => {
    assert.ok(isFixtureLibrary(first.dir));
    assert.equal((await readdir(join(first.dir, "markdown"))).length, 6);
    assert.equal((await readdir(join(first.dir, "chunks"))).length, 6);

    const chunks = (await Promise.all(FIXTURE_SOURCES.map((slug) => readChunks(first.dir, slug)))).flat();
    assert.deepEqual(rowCounts(first.dir), [chunks.length, chunks.length, chunks.length]);
    assert.ok((await readChunks(first.dir, TRANSCRIPT_SOURCE)).some((chunk) => chunk.timestamp));
  });

  test("covers the branches of the chunker", async () => {
    const section = async (slug: string, heading: string) =>
      (await readChunks(first.dir, slug)).filter((chunk) => chunk.headings.at(-1) === heading);

    const cut = await section("shape-up", "Tide tables");
    assert.equal(cut.length, 2);
    assert.ok(cut.every((chunk) => chunk.text.length <= 3200 && !chunk.text.includes("\n")));
    assert.equal(cut[0]!.headings.length, 3);

    const packed = await section("ai-engineering", "Pond dredging");
    assert.equal(packed.length, 2);
    assert.ok(packed.every((chunk) => chunk.text.includes("\n\n")));

    const [short] = await section("the-ai-playbook", "Wood ash");
    assert.ok(short!.tokens < 20);

    const markdown = await readFile(join(first.dir, "markdown", "inspired.md"), "utf8");
    assert.ok(markdown.includes("<span") && markdown.includes("!["));
    const cleaned = (await readChunks(first.dir, "inspired")).map((chunk) => chunk.text).join(" ");
    assert.ok(!cleaned.includes("<span") && !cleaned.includes("!["));
  });

  test("is the same, byte for byte, on a second build", async () => {
    const files = [
      ...FIXTURE_SOURCES.flatMap((slug) => [`markdown/${slug}.md`, `chunks/${slug}.jsonl`]),
      "eval/questions.jsonl",
      "eval/guard-queries.jsonl",
    ];
    for (const file of files) {
      assert.ok((await readFile(join(first.dir, file))).equals(await readFile(join(second.dir, file))), file);
    }
    const vectors = (dir: string) =>
      readIndex(dir, (db) => db.prepare("select id, embedding from chunks_vec order by id").all());
    assert.ok(vectors(first.dir).length > 0);
    assert.deepEqual(vectors(first.dir), vectors(second.dir));
  });

  test("eval and snapshot read the questions of the library and keep the snapshot in it", () => {
    const env = { BOOKS_MCP_HOME: first.dir };
    const evaluation = node(["src/eval.ts"], env);
    assert.equal(evaluation.status, 0, evaluation.stderr);
    assert.match(evaluation.stdout, /^vector: recall@5 = 11\/12 /m);
    assert.match(evaluation.stdout, /^hybrid: recall@5 = 11\/12 /m);
    assert.deepEqual(evaluation.stdout.match(/miss: .*/g), [`miss: ${PLANNED_MISS}`, `miss: ${PLANNED_MISS}`]);

    const save = node(["src/snapshot.ts", "save", "before"], env);
    assert.equal(save.status, 0, save.stderr);
    assert.equal(save.stdout, "saved 18 queries to data/snapshots/before.json\n");
    assert.ok(existsSync(join(first.dir, "snapshots", "before.json")));

    const diff = node(["src/snapshot.ts", "diff", "before", "before"], env);
    assert.equal(diff.status, 0, diff.stderr);
    assert.match(diff.stdout, /hybrid top-5 identical for every query/);
  });
});

test("BOOKS_MCP_HOME names the library, and the data folder of the checkout stays the default", async () => {
  const paths = JSON.stringify(pathToFileURL(join(ROOT, "src/paths.ts")).href);
  const code = `const p = await import(${paths});
    console.log(JSON.stringify([p.LIBRARY, p.DATA_DB, p.DATA_SNAPSHOTS, p.EVAL_DIR]));`;
  const read = (home: string) => evaluate<string[]>(code, { BOOKS_MCP_HOME: home });

  assert.deepEqual(read(""), [
    join(ROOT, "data"),
    join(ROOT, "data", "db"),
    join(ROOT, "data", "snapshots"),
    join(ROOT, "eval"),
  ]);
  await withTempLibrary((dir) => {
    assert.deepEqual(read(dir), [dir, join(dir, "db"), join(dir, "snapshots"), join(dir, "eval")]);
  });
});

test("the tests refuse a library without the fixture marker", async () => {
  await withTempLibrary(async (dir) => {
    const load = () => node(["--import", "./test/setup.ts", "-e", ""], { BOOKS_MCP_HOME: dir });
    const refused = load();
    assert.notEqual(refused.status, 0);
    assert.ok(refused.stderr.includes(dir), refused.stderr);

    await writeFile(join(dir, ".fixture-library"), "");
    assert.equal(load().status, 0);
  });
});

test("without BOOKS_MCP_HOME the tests get the fake embedder and a folder that does not exist", () => {
  // This process was started by the test runner, so it shows that the runner passes the setup on.
  assert.equal(process.env.BOOKS_MCP_EMBEDDER, "fake");
  assert.ok(process.env.BOOKS_MCP_HOME);

  const print = "console.log(JSON.stringify([process.env.BOOKS_MCP_HOME, process.env.BOOKS_MCP_EMBEDDER]))";
  const result = node(["--import", "./test/setup.ts", "-e", print], { BOOKS_MCP_HOME: "", BOOKS_MCP_EMBEDDER: "" });
  assert.equal(result.status, 0, result.stderr);
  const [home, embedder] = JSON.parse(result.stdout) as [string, string];
  assert.ok(home.startsWith(join(tmpdir(), "books-mcp-no-library-")), home);
  assert.ok(!existsSync(home));
  assert.equal(embedder, "fake");
});

test("the fake embedder refuses a library without the fixture marker", async () => {
  await withTempLibrary((dir) => {
    const messages = evaluate<string[]>(
      `const { embedQuery, embedDocuments } = await import(${JSON.stringify(EMBEDDING)});
       const message = (call) => call.then(() => "no error", (error) => error.message);
       console.log(JSON.stringify([await message(embedQuery("tram")), await message(embedDocuments(["tram"]))]));`,
      { BOOKS_MCP_HOME: dir, BOOKS_MCP_EMBEDDER: "fake" },
    );
    for (const message of messages) {
      assert.match(message, /the fake embedder only runs in a library with the \.fixture-library marker/);
      assert.ok(message.includes(dir), message);
    }
  });
});

test("the fake embedder gives stable unit vectors and never loads the model library", async () => {
  await withTempLibrary(async (dir) => {
    await writeFile(join(dir, ".fixture-library"), "");
    const texts = ["tram depot winter timetable", "Tram, depot: winter timetable!", "orchard quince sluice", "a", ""];
    const { name, vectors, query } = evaluate<{ name: string; vectors: number[][]; query: number[] }>(
      `import { registerHooks } from "node:module";
       registerHooks({ resolve(specifier, context, next) {
         if (specifier === "@huggingface/transformers") throw new Error("the model library was loaded");
         return next(specifier, context);
       } });
       const embedder = (await import(${JSON.stringify(EMBEDDING)})).getEmbedder();
       const vectors = await embedder.embedDocuments(${JSON.stringify(texts)});
       const query = await embedder.embedQuery(${JSON.stringify(texts[0])});
       console.log(JSON.stringify({ name: embedder.name, vectors: vectors.map((v) => [...v]), query: [...query] }));`,
      { BOOKS_MCP_HOME: dir, BOOKS_MCP_EMBEDDER: "fake" },
    );
    const dot = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i]!, 0);

    assert.equal(name, "fake");
    for (const vector of vectors) {
      assert.equal(vector.length, 768);
      assert.ok(Math.abs(Math.sqrt(dot(vector, vector)) - 1) < 1e-6);
    }
    assert.deepEqual(vectors[0], vectors[1]);
    assert.deepEqual(vectors[0], query);
    assert.ok(dot(vectors[0]!, vectors[2]!) < 0.2);
    // The published FNV-1a value of "a" is 0xe40c292c: bucket 556, and its top bit gives -1.
    assert.deepEqual(
      vectors[3]!.flatMap((value, i) => (value ? [[i, value]] : [])),
      [[556, -1]],
    );
  });
});

test("the real embedder asks the model for the same vectors as before", () => {
  const stub = `export async function pipeline(task, model, options) {
    globalThis.calls = [[task, model, options]];
    return async (texts, settings) => {
      globalThis.calls.push([texts, settings]);
      return { data: new Float32Array(texts.length * 768) };
    };
  }`;
  const url = JSON.stringify(`data:text/javascript,${encodeURIComponent(stub)}`);
  const calls = evaluate<unknown[]>(
    `import { registerHooks } from "node:module";
     registerHooks({ resolve(specifier, context, next) {
       return specifier === "@huggingface/transformers" ? { url: ${url}, shortCircuit: true } : next(specifier, context);
     } });
     const { embedDocuments, embedQuery } = await import(${JSON.stringify(EMBEDDING)});
     await embedDocuments(["one", "two"]);
     await embedQuery("three");
     console.log(JSON.stringify(globalThis.calls));`,
    { BOOKS_MCP_EMBEDDER: "real" },
  );
  const settings = { pooling: "mean", normalize: true };
  assert.deepEqual(calls, [
    ["feature-extraction", MODEL, { dtype: "q8" }],
    [["search_document: one", "search_document: two"], settings],
    [["search_query: three"], settings],
  ]);
});

test("BOOKS_MCP_EMBEDDER picks the embedder and refuses any other value", () => {
  const saved = process.env.BOOKS_MCP_EMBEDDER;
  try {
    delete process.env.BOOKS_MCP_EMBEDDER;
    assert.equal(getEmbedder().name, MODEL);
    process.env.BOOKS_MCP_EMBEDDER = "real";
    assert.equal(getEmbedder().name, MODEL);
    process.env.BOOKS_MCP_EMBEDDER = "fake";
    assert.equal(getEmbedder().name, "fake");
    process.env.BOOKS_MCP_EMBEDDER = "other";
    assert.throws(() => getEmbedder(), /must be "real" or "fake", not "other"/);
  } finally {
    process.env.BOOKS_MCP_EMBEDDER = saved;
  }
});

test("the questions of a data folder are beside it, and any other library carries its own", async () => {
  await withTempLibrary(async (dir) => {
    const data = join(dir, "data");
    assert.equal(evalDirOf(data), join(data, "eval"));

    await mkdir(join(dir, "eval"), { recursive: true });
    await writeFile(join(dir, "eval", "questions.jsonl"), "");
    assert.equal(evalDirOf(data), join(dir, "eval"));
    assert.equal(evalDirOf(join(dir, "books")), join(dir, "books", "eval"));
  });
});

test("a large index holds 12,000 chunks of 40 books in all three tables", async () => {
  await withTempLibrary(async (dir) => {
    assert.deepEqual(await fillLargeIndex(dir), { chunks: 12000, books: 40 });
    assert.ok(isFixtureLibrary(dir));
    assert.deepEqual(rowCounts(dir), [12000, 12000, 12000]);
    const books = readIndex(dir, (db) => db.prepare("select distinct book from chunks order by book").all()) as {
      book: string;
    }[];
    assert.equal(books.length, 40);
    assert.deepEqual([books[0]!.book, books.at(-1)!.book], ["bulk-00", "bulk-39"]);
  });
});
