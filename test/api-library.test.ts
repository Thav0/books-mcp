// The routes that show the library. Each answer is held against the index that it was read from.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type {
  ApiError,
  ChunkDetail,
  ChunkPage,
  ConvertersResponse,
  HeadingNode,
  LibrarySummary,
  SearchResponse,
  ShelfView,
  SourceDetail,
} from "../src/app/contract.ts";
import type { Db } from "../src/db.ts";
import type { App } from "./helpers/app.ts";
import { buildFixtureLibrary, buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";

const template = await makeTempLibrary();
process.env.BOOKS_MCP_HOME = template.dir;
const { booksOf, readCatalog, readSeed } = await import("../src/catalog.ts");
const { changeIdOf, openIndex } = await import("../src/db.ts");
const { embedQuery } = await import("../src/embedding.ts");
const { nearestIds, searchFtsIds, searchHybrid, searchVector } = await import("../src/search.ts");
const { CONVERTERS, pickConverter } = await import("../src/convert/index.ts");
const { startApp, startAppOnCopy } = await import("./helpers/app.ts");
const { cli, indexOf, inspect, ROOT } = await import("./helpers/library-commands.ts");
const { startServer } = await import("./helpers/mcp-client.ts");

before(() => buildFixtureLibrary(template.dir));
after(() => template.remove());

const QUESTION = "lantern wick foghorn headland";
// Words of the ai shelf, so a product search that drops its filter finds them there.
const AI_WORDS = "kiln cone bisque soak";

const start = (t: TestContext, options?: { env?: Record<string, string> }) => startAppOnCopy(t, template.dir, options);
const rows = <T>(library: string, sql: string, ...values: (string | number)[]) =>
  inspect(indexOf(library), (db) => db.prepare(sql).all(...values) as T[]);
const count = (library: string, sql: string, ...values: (string | number)[]) =>
  (rows<{ n: number }>(library, `select count(*) as n from ${sql}`, ...values)[0] as { n: number }).n;
const appRows = <T>(library: string, sql: string) =>
  inspect(join(library, "db", "app.sqlite"), (db) => db.prepare(sql).all() as T[]);
const query = (values: Record<string, string>) => new URLSearchParams(values).toString();

// The hooks of a test run in the order of their registration. So the close is registered before the start,
// which registers the removal of the folder, because Windows does not remove an open file.
async function startWithIndex(t: TestContext) {
  let db: Db | undefined;
  t.after(() => db?.close());
  const { library, app } = await start(t);
  db = openIndex(indexOf(library), { readOnly: true });
  return { library, app, db };
}

async function refused(app: App, path: string, status: number, code: string): Promise<ApiError["error"]> {
  const response = await app.api(path);
  const body = (await response.json()) as ApiError;
  assert.equal(response.status, status, `${path} answered ${response.status}: ${JSON.stringify(body)}`);
  assert.equal(body.error.code, code, path);
  return body.error;
}

function evaluate(library: string, ...args: string[]): void {
  const result = cli(library, "eval", ...args);
  assert.equal(result.status, 0, result.stderr);
}

test("the summary counts what the index holds, the newest source, the runs and the jobs", async (t) => {
  const { library, app } = await start(t);
  inspect(indexOf(library), (db) =>
    db.prepare("update sources set updated_at = '2100-01-01T00:00:00.000Z' where slug = 'inspired'").run(),
  );
  const summary = await app.json<LibrarySummary>("/api/library");
  assert.equal(summary.indexState, "current");
  assert.equal(summary.indexBytes, statSync(indexOf(library)).size);
  assert.equal(summary.changeId, inspect(indexOf(library), changeIdOf));
  assert.equal(summary.shelves, count(library, "shelves"));
  assert.equal(summary.sources, count(library, "sources"));
  assert.equal(summary.chunks, count(library, "chunks"));
  assert.equal(summary.lastImport?.slug, "inspired");
  assert.equal(summary.lastImport.at, "2100-01-01T00:00:00.000Z");
  assert.equal(summary.lastRun, null);
  assert.equal(summary.baseline, null);
  assert.deepEqual([summary.jobsInReview, summary.jobsActive], [0, 0]);

  evaluate(library, "--pin");
  evaluate(library);
  const after = await app.json<LibrarySummary>("/api/library");
  const [run] = appRows<{ counted: number; metrics_json: string }>(
    library,
    "select counted, metrics_json from eval_runs where id = 2",
  );
  const hybrid = JSON.parse(run!.metrics_json).hybrid.all as { recall5: number; reciprocalSum: number };
  assert.equal(after.lastRun?.id, 2);
  assert.equal(after.lastRun.pinned, false);
  assert.deepEqual([after.lastRun.hybrid.total, after.lastRun.hybrid.recall5], [run!.counted, hybrid.recall5]);
  assert.equal(after.lastRun.hybrid.mrr5, hybrid.reciprocalSum / run!.counted);
  assert.equal(after.baseline?.id, 1);
  assert.equal(after.baseline.pinned, true);

  const file = join(library, "lamp-notes.md");
  writeFileSync(file, "# Lamp Notes\n\n## Trimming\n\nThe warden trims the wick of the lamp before dusk.\n");
  const imported = cli(library, "import", file, "--shelf", "product");
  assert.equal(imported.status, 0, imported.stderr);
  const jobs = async () => {
    const { jobsInReview, jobsActive } = await app.json<LibrarySummary>("/api/library");
    return [jobsInReview, jobsActive];
  };
  assert.deepEqual(await jobs(), [1, 0]);
  for (const state of ["queued", "running"]) {
    appRows(library, `update jobs set state = '${state}'`);
    assert.deepEqual(await jobs(), [0, 1], state);
  }
});

test("every shelf of the catalog is there in order, with its sources, their chunks and its recall", async (t) => {
  const { library, app } = await start(t);
  const shelves = await app.json<ShelfView[]>("/api/shelves");
  const ids = rows<{ id: string }>(library, "select id from shelves order by position").map((row) => row.id);
  assert.deepEqual(shelves.map((shelf) => shelf.id), ids);
  for (const shelf of shelves) {
    const slugs = rows<{ slug: string }>(library, "select slug from sources where shelf_id = ? order by rowid", shelf.id);
    assert.deepEqual(shelf.sources.map((source) => source.slug), slugs.map((row) => row.slug), shelf.id);
    for (const source of shelf.sources) {
      const [numbers] = rows<{ n: number; average: number; max: number }>(
        library,
        "select count(*) as n, avg(tokens) as average, max(tokens) as max from chunks where book = ?",
        source.slug,
      );
      assert.ok(numbers!.n > 0, source.slug);
      assert.equal(source.chunks, numbers!.n, source.slug);
      assert.deepEqual(source.tokens, { average: Math.round(numbers!.average), max: numbers!.max }, source.slug);
      assert.ok(source.addedAt && source.updatedAt, source.slug);
    }
    assert.equal(shelf.chunks, shelf.sources.reduce((sum, source) => sum + source.chunks, 0), shelf.id);
    assert.equal(shelf.recall, null, shelf.id);
  }
  assert.equal(shelves.reduce((sum, shelf) => sum + shelf.chunks, 0), count(library, "chunks"));

  evaluate(library);
  const [run] = appRows<{ metrics_json: string }>(library, "select metrics_json from eval_runs");
  const stored = JSON.parse(run!.metrics_json).hybrid.shelves as Record<string, { recall5: number; total: number }>;
  const after = await app.json<ShelfView[]>("/api/shelves");
  for (const shelf of after) {
    const of = stored[shelf.id];
    assert.deepEqual(shelf.recall, of ? { hit: of.recall5, total: of.total } : null, shelf.id);
  }
  assert.ok(after.some((shelf) => shelf.recall !== null));
});

test("tiny and oversized chunks give warnings and a health, exactly at the limits", async (t) => {
  const { library, app } = await start(t);
  const sizeOf = (slug: string) => count(library, "chunks where book = ?", slug);
  // Sets the tokens of the next rows of one source, from the row given.
  const set = (slug: string, tokens: number, from: number, rowsToSet: number) =>
    inspect(indexOf(library), (db: Db) =>
      db
        .prepare(
          `update chunks set tokens = ? where rowid in
             (select rowid from chunks where book = ? order by rowid limit ? offset ?)`,
        )
        .run(tokens, slug, rowsToSet, from),
    );
  inspect(indexOf(library), (db) => db.exec("update chunks set tokens = 100"));

  // One chunk in ten is not yet more than one in ten, and 50 tokens are not tiny.
  const allowed = Math.floor(sizeOf("shape-up") / 10);
  assert.ok(allowed >= 1, "shape-up has ten chunks or more");
  set("shape-up", 49, 0, allowed);
  set("shape-up", 50, allowed, 1);
  const above = Math.floor(sizeOf("inspired") / 10) + 1;
  set("inspired", 49, 0, above);
  // 1,000 tokens are not oversized.
  set("lean-analytics", 1001, 0, 1);
  set("lean-analytics", 1000, 1, 1);
  const both = Math.floor(sizeOf("the-ai-playbook") / 10) + 1;
  set("the-ai-playbook", 49, 0, both);
  set("the-ai-playbook", 1001, both, 2);

  const shelves = await app.json<ShelfView[]>("/api/shelves");
  const sources = new Map(shelves.flatMap((shelf) => shelf.sources).map((source) => [source.slug, source]));
  const view = (slug: string) => {
    const { tiny, oversized, health, warnings } = sources.get(slug)!;
    return { tiny, oversized, health, warnings };
  };
  assert.deepEqual(view("shape-up"), { tiny: allowed, oversized: 0, health: "good", warnings: [] });
  assert.deepEqual(view("inspired"), {
    tiny: above,
    oversized: 0,
    health: "warn",
    warnings: [`${above} of ${sizeOf("inspired")} chunks have under 50 tokens`],
  });
  assert.deepEqual(view("lean-analytics"), {
    tiny: 0,
    oversized: 1,
    health: "warn",
    warnings: ["1 chunk has over 1,000 tokens"],
  });
  assert.deepEqual(view("the-ai-playbook"), {
    tiny: both,
    oversized: 2,
    health: "review",
    warnings: [
      `${both} of ${sizeOf("the-ai-playbook")} chunks have under 50 tokens`,
      "2 chunks have over 1,000 tokens",
    ],
  });
});

test("the detail and the structure of a source agree with its chunks", async (t) => {
  const { library, app } = await start(t);
  inspect(indexOf(library), (db) => {
    db.exec(`update chunks set headings = '[]'
             where rowid = (select min(rowid) from chunks where book = 'shape-up')`);
    db.prepare(
      `update sources set origin_name = ?, origin_sha256 = ?, converter = ?, converter_version = ?, job_id = ?
       where slug = 'shape-up'`,
    ).run("harbour.epub", "0123456789abcdef".repeat(4), "epub", "1.2", "job-1");
  });
  const stored = rows<{ headings: string; tokens: number }>(
    library,
    "select headings, tokens from chunks where book = 'shape-up' order by rowid",
  );
  const paths = stored.map((row) => JSON.parse(row.headings) as string[]);
  const sizes = stored.map((row) => row.tokens).sort((a, b) => a - b);
  const detail = await app.json<SourceDetail>("/api/sources/shape-up");
  assert.equal(detail.slug, "shape-up");
  assert.equal(detail.chunks, stored.length);
  assert.deepEqual(detail.origin, { name: "harbour.epub", sha256Prefix: "0123456789ab" });
  assert.deepEqual([detail.converter, detail.converterVersion, detail.jobId], ["epub", "1.2", "job-1"]);
  const middle = sizes.length / 2;
  const median = sizes.length % 2 ? sizes[Math.floor(middle)]! : Math.round((sizes[middle - 1]! + sizes[middle]!) / 2);
  assert.deepEqual(detail.tokensAll, { total: sizes.reduce((a, b) => a + b, 0), min: sizes[0], median });
  assert.equal(detail.headingPaths, new Set(stored.map((row) => row.headings).filter((path) => path !== "[]")).size);
  const depth: Record<string, number> = {};
  for (const path of paths) depth[path.length] = (depth[path.length] ?? 0) + 1;
  assert.deepEqual(detail.depth, depth);
  assert.equal(detail.depth["0"], 1);
  const asked = readFileSync(join(library, "eval", "questions.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { question: string; book: string; heading?: string })
    .filter((golden) => golden.book === "shape-up");
  assert.deepEqual(
    detail.golden,
    asked.map(({ question, heading }) => ({ question, heading: heading ?? null, hybridRank: null, vectorRank: null })),
  );

  const tree = await app.json<HeadingNode[]>("/api/sources/shape-up/structure");
  assert.equal(tree.reduce((sum, node) => sum + node.chunks, 0), stored.length);
  assert.equal(tree.find((node) => node.title === "")?.chunks, 1, "the chunk with no heading has a node of its own");
  // Each node counts the chunks whose path starts with its path.
  const walk = (nodes: HeadingNode[], above: string[]) => {
    for (const node of nodes) {
      const path = [...above, node.title];
      const under = paths.filter((other) => {
        const whole = other.length ? other : [""];
        return path.every((title, i) => whole[i] === title);
      });
      assert.equal(node.chunks, under.length, path.join(" > "));
      walk(node.children, path);
    }
  };
  walk(tree, []);

  for (const path of ["", "/structure", "/chunks"]) {
    await refused(app, `/api/sources/unknown${path}`, 404, "not-found");
  }
});

test("the golden questions of a source carry the ranks of the last run", async (t) => {
  const { library, app } = await start(t);
  evaluate(library);
  const stored = appRows<{ mode: string; question: string; rank: number | null }>(
    library,
    "select mode, question, rank from eval_results where book = 'ai-evals-course-lectures'",
  );
  const rankOf = (mode: string, question: string) =>
    stored.find((row) => row.mode === mode && row.question === question)!.rank;
  const { golden } = await app.json<SourceDetail>("/api/sources/ai-evals-course-lectures");
  assert.equal(golden.length, 2);
  for (const { question, hybridRank, vectorRank } of golden) {
    assert.deepEqual([hybridRank, vectorRank], [rankOf("hybrid", question), rankOf("vector", question)], question);
  }
  assert.ok(golden.some((entry) => entry.hybridRank !== null), "one question found its answer");
  assert.ok(golden.some((entry) => entry.hybridRank === null), "the planned miss");
});

test("the chunks of a source come in pages, in the order of the table", async (t) => {
  const { library, app } = await start(t);
  inspect(indexOf(library), (db) => {
    db.exec("update chunks set tokens = 100 where book = 'shape-up'");
    const [first, second] = db.prepare("select id from chunks where book = 'shape-up' order by rowid").all() as {
      id: string;
    }[];
    db.prepare("update chunks set tokens = 49, text = ? where id = ?").run(`Lamp \n\n\t ${"wick ".repeat(80)}`, first!.id);
    db.prepare("update chunks set tokens = 1001 where id = ?").run(second!.id);
  });
  const stored = rows<{ id: string; text: string }>(
    library,
    "select id, text from chunks where book = 'shape-up' order by rowid",
  );
  const paged: ChunkPage["rows"] = [];
  for (let offset = 0; offset < stored.length; offset += 5) {
    const page = await app.json<ChunkPage>(`/api/sources/shape-up/chunks?offset=${offset}&limit=5`);
    assert.equal(page.total, stored.length);
    assert.equal(page.rows.length, Math.min(5, stored.length - offset));
    paged.push(...page.rows);
  }
  assert.deepEqual(paged.map((row) => row.id), stored.map((row) => row.id));
  assert.deepEqual(paged.map((row) => row.position), stored.map((_, i) => i));
  assert.equal(paged[0]!.preview, `Lamp ${"wick ".repeat(80)}`.slice(0, 240));
  assert.equal(paged[2]!.preview, stored[2]!.text.replace(/\s+/g, " ").slice(0, 240));
  assert.deepEqual(paged.slice(0, 3).map((row) => row.flags), [["tiny"], ["oversized"], []]);

  inspect(indexOf(library), (db) => {
    const insert = db.prepare("insert into chunks (id, book, headings, text, tokens) values (?, 'inspired', '[]', 'x', 100)");
    for (let i = 0; i < 60; i++) insert.run(`inspired#extra-${i}`);
  });
  const total = count(library, "chunks where book = ?", "inspired");
  const usual = await app.json<ChunkPage>("/api/sources/inspired/chunks");
  assert.deepEqual([usual.rows.length, usual.total], [50, total]);
  const all = await app.json<ChunkPage>("/api/sources/inspired/chunks?limit=200");
  assert.equal(all.rows.length, total);

  for (const bad of ["limit=201", "limit=0", "offset=-1", "limit=many"]) {
    await refused(app, `/api/sources/shape-up/chunks?${bad}`, 400, "bad-request");
  }
});

test("one chunk has the text of its row, and previous and next walk the whole source both ways", async (t) => {
  const { library, app } = await start(t);
  // A source in the middle of the table, so a neighbor of another source would show.
  const stored = rows<{ id: string; headings: string; text: string; tokens: number; timestamp: string | null }>(
    library,
    "select id, headings, text, tokens, timestamp from chunks where book = 'lean-analytics' order by rowid",
  );
  const read = (id: string) => app.json<ChunkDetail>(`/api/chunks/${encodeURIComponent(id)}`);
  const forward: string[] = [];
  let next: string | null = stored[0]!.id;
  let last = "";
  while (next) {
    const chunk: ChunkDetail = await read(next);
    const row = stored[forward.length]!;
    assert.deepEqual(
      [chunk.id, chunk.slug, chunk.position, chunk.text, chunk.tokens, chunk.timestamp, chunk.headings],
      [row.id, "lean-analytics", forward.length, row.text, row.tokens, row.timestamp, JSON.parse(row.headings)],
    );
    if (!forward.length) assert.equal(chunk.previousId, null);
    forward.push(chunk.id);
    last = chunk.id;
    next = chunk.nextId;
  }
  assert.deepEqual(forward, stored.map((row) => row.id));
  assert.ok(stored.some((row) => row.timestamp), "a transcript has times");
  const backward: string[] = [];
  for (let id: string | null = last; id; id = (await read(id)).previousId) backward.push(id);
  assert.deepEqual(backward, [...forward].reverse());
  await refused(app, "/api/chunks/unknown%231", 404, "not-found");
});

test("a search finds what a tool call of the shelf finds, with the blocks that it would get", async (t) => {
  const { library, app, db } = await startWithIndex(t);
  const product = booksOf(readCatalog(db), "product");
  const search = (values: Record<string, string>) => app.json<SearchResponse>(`/api/search?${query(values)}`);

  for (const q of [QUESTION, AI_WORDS]) {
    const found = await search({ q, shelf: "product" });
    const expected = await searchHybrid(db, q, 5, product);
    assert.deepEqual(found.results.map((r) => r.id), expected.map((hit) => hit.id), q);
    assert.ok(found.results.length === 5 && found.results.every((r) => product.includes(r.slug)), q);
    const near = nearestIds(db, await embedQuery(q), 20, product);
    const words = searchFtsIds(db, q, 20, product);
    for (const [i, result] of found.results.entries()) {
      const place = near.findIndex((entry) => entry.id === result.id);
      assert.equal(result.rank, i + 1);
      assert.equal(result.score, expected[i]!.score);
      assert.equal(result.text, expected[i]!.text);
      assert.deepEqual(result.vector, place < 0 ? null : { rank: place + 1, similarity: 1 - near[place]!.distance });
      assert.equal(result.textRank, words.includes(result.id) ? words.indexOf(result.id) + 1 : null);
    }
    if (q === QUESTION) assert.ok(found.results.some((r) => r.textRank !== null), "the words are in the shelf");
    assert.deepEqual(found.toolCall, { name: "search_product_knowledge", arguments: { query: q, limit: 5 } });
    assert.deepEqual([found.query, found.mode, found.shelfId, found.book, found.limit], [q, "hybrid", "product", null, 5]);
    assert.equal(found.blocks.length, found.results.length);
    assert.ok(found.blocks.every((block) => block.startsWith("Source: ") && block.includes("<passage ")));
    assert.equal(found.tokenEstimate, Math.ceil(found.blocks.join("").length / 4));
    // The search ran in a process of its own, so its start is part of what the request waited.
    const { startMs, embedMs, vectorMs, textMs, totalMs } = found.timings;
    assert.ok(startMs > 0 && embedMs >= 0, JSON.stringify(found.timings));
    assert.ok(totalMs >= startMs + embedMs + vectorMs + textMs, JSON.stringify(found.timings));
  }

  // The blocks are those of the search server, apart from the random id of each call.
  const server = startServer(join(ROOT, "src/server.ts"), { BOOKS_MCP_HOME: library, BOOKS_MCP_EMBEDDER: "fake" });
  await server.initialize();
  const { result } = await server.request("tools/call", {
    name: "search_product_knowledge",
    arguments: { query: QUESTION },
  });
  // Closed here and not in a hook, so its index is free before the folder goes.
  await server.close();
  const told = (result as { content: { text: string }[] }).content.map((entry) => entry.text);
  const withoutCall = (blocks: string[]) => blocks.map((block) => block.replace(/id="[0-9a-f]{6}-/, 'id="'));
  assert.deepEqual(withoutCall((await search({ q: QUESTION, shelf: "product" })).blocks), withoutCall(told));

  const vector = await search({ q: QUESTION, shelf: "product", mode: "vector", limit: "3" });
  const nearest = await searchVector(db, QUESTION, 3, product);
  assert.deepEqual(vector.results.map((r) => r.id), nearest.map((hit) => hit.id));
  assert.deepEqual(vector.results.map((r) => r.score), nearest.map((hit) => hit.score));
  assert.deepEqual(vector.results.map((r) => r.vector?.rank), [1, 2, 3]);

  writeFileSync(join(library, "settings.json"), '{ "wrapPassages": false }\n');
  const plain = await search({ q: QUESTION, shelf: "product" });
  assert.ok(plain.blocks.every((block) => block.startsWith("Source: ") && !block.includes("<passage ")));
});

test("a search stays inside the source it is asked for, and refuses what the library does not have", async (t) => {
  const { app, db } = await startWithIndex(t);
  const catalog = readCatalog(db);
  const search = (values: Record<string, string>) => app.json<SearchResponse>(`/api/search?${query(values)}`);

  const inShelf = await search({ q: AI_WORDS, shelf: "product", book: "inspired", limit: "3" });
  assert.ok(inShelf.results.length === 3 && inShelf.results.every((r) => r.slug === "inspired"));
  assert.deepEqual(inShelf.toolCall?.arguments, { query: AI_WORDS, book: "inspired", limit: 3 });
  assert.equal(inShelf.book, "inspired");
  const alone = await search({ q: AI_WORDS, book: "inspired" });
  assert.ok(alone.results.length > 0 && alone.results.every((r) => r.slug === "inspired"));
  assert.deepEqual([alone.toolCall, alone.shelfId], [null, null]);
  const everything = await search({ q: AI_WORDS });
  assert.deepEqual(everything.results.map((r) => r.id), (await searchHybrid(db, AI_WORDS, 5)).map((hit) => hit.id));
  assert.ok(everything.results.some((r) => r.slug === "the-ai-playbook"));
  assert.equal(everything.toolCall, null);

  const shelfIds = catalog.shelves.map((shelf) => shelf.id);
  const slugs = catalog.sources.map((source) => source.slug);
  const bad = (values: Record<string, string>) => refused(app, `/api/search?${query(values)}`, 400, "bad-request");
  await bad({ q: "a" });
  await bad({});
  await bad({ q: QUESTION, limit: "0" });
  await bad({ q: QUESTION, limit: "11" });
  await bad({ q: QUESTION, mode: "fuzzy" });
  assert.deepEqual((await bad({ q: QUESTION, shelf: "nothing" })).detail, shelfIds);
  assert.deepEqual((await bad({ q: QUESTION, book: "nothing" })).detail, slugs);
  const otherShelf = await bad({ q: QUESTION, shelf: "product", book: "ai-engineering" });
  assert.deepEqual(otherShelf.detail, booksOf(catalog, "product"));
});

test("the text search works with no model", async (t) => {
  const { library, app } = await start(t);
  // Another model in the index makes every search that embeds a query stop.
  inspect(indexOf(library), (db) => db.exec("update meta set value = 'other-model' where key = 'embed_model'"));
  const address = (mode: string) => `/api/search?${query({ q: "lantern wick", shelf: "product", mode, limit: "2" })}`;
  await refused(app, address("hybrid"), 409, "refused");
  await refused(app, address("vector"), 409, "refused");
  const found = await app.json<SearchResponse>(address("text"));
  const expected = inspect(indexOf(library), (db) => searchFtsIds(db, "lantern wick", 2, ["shape-up", "inspired"]));
  assert.ok(expected.length > 0);
  assert.deepEqual(found.results.map((r) => r.id), expected);
  assert.deepEqual(
    found.results.map((r) => [r.rank, r.textRank, r.score, r.vector]),
    expected.map((_, i) => [i + 1, i + 1, null, null]),
  );
  // No query is embedded, so the app answers by itself.
  assert.deepEqual([found.timings.embedMs, found.timings.startMs], [0, 0]);
  assert.equal(found.blocks.length, expected.length);
});

test("a mistake in the code is a 500 from the search process as from the app itself", async (t) => {
  const { library, app } = await start(t);
  // Headings that are no JSON make a search throw a SyntaxError, which is no stop that a person can act on.
  inspect(indexOf(library), (db) => db.exec("update chunks set headings = 'no list'"));
  const address = (mode: string) => `/api/search?${query({ q: "lantern wick", shelf: "product", mode })}`;
  for (const mode of ["hybrid", "vector", "text"]) await refused(app, address(mode), 500, "internal");
});

test("every converter is listed once, each type has one default, and each program is asked once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "books-mcp-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const asked = join(dir, "asked.log");
  const script = join(dir, "program.mjs");
  writeFileSync(script, 'import { appendFileSync } from "node:fs";\nappendFileSync(process.argv[2], "x");\nconsole.log("program 9.8.7");\n');
  const missing = JSON.stringify([join(dir, "no-such-program")]);
  const { app } = await start(t, {
    env: {
      BOOKS_MCP_TOOL_PANDOC: JSON.stringify([process.execPath, script, asked]),
      BOOKS_MCP_TOOL_MARKER: missing,
      BOOKS_MCP_TOOL_WHISPER: missing,
    },
  });
  const { converters, tools } = await app.json<ConvertersResponse>("/api/converters");
  assert.deepEqual(converters.map((c) => c.id), CONVERTERS.map((c) => c.id));
  for (const type of new Set(CONVERTERS.flatMap((c) => c.types))) {
    const defaults = converters.filter((c) => c.defaultFor.includes(type));
    assert.deepEqual(defaults.map((c) => c.id), [(await pickConverter(type)).converter.id], type);
  }
  const byId = new Map(converters.map((c) => [c.id, c]));
  const pandoc = byId.get("pandoc")!;
  assert.deepEqual([pandoc.external, pandoc.available, pandoc.version, pandoc.reason], [true, true, "9.8.7", null]);
  const marker = byId.get("marker")!;
  assert.deepEqual([marker.available, marker.version, marker.reason], [false, null, "Marker is not installed"]);
  assert.deepEqual(marker.types, ["pdf"]);
  assert.deepEqual(tools, [
    { name: "marker", installed: false, version: null, reason: "Marker is not installed" },
    { name: "pandoc", installed: true, version: "9.8.7", reason: null },
    { name: "whisper", installed: false, version: null, reason: "Whisper is not installed" },
  ]);
  assert.equal(readFileSync(asked, "utf8"), "x", "pandoc was started once");
});

test("a library with no index, or an empty one, answers with zeros and empty lists", async (t) => {
  for (const emptyFile of [false, true]) {
    const library = await makeTempLibrary();
    writeFileSync(join(library.dir, ".fixture-library"), "");
    if (emptyFile) {
      mkdirSync(join(library.dir, "db"));
      writeFileSync(join(library.dir, "db", "books.sqlite"), "");
    }
    const app = await startApp(t, library.dir);
    t.after(library.remove);
    const summary = await app.json<LibrarySummary>("/api/library");
    assert.deepEqual(summary, {
      indexState: "empty",
      changeId: "",
      indexBytes: 0,
      shelves: 0,
      sources: 0,
      chunks: 0,
      lastImport: null,
      lastRun: null,
      baseline: null,
      jobsInReview: 0,
      jobsActive: 0,
    });
    assert.deepEqual(await app.json<ShelfView[]>("/api/shelves"), []);
    for (const mode of ["hybrid", "text"]) {
      const found = await app.json<SearchResponse>(`/api/search?q=lantern&mode=${mode}`);
      assert.deepEqual([found.results, found.blocks, found.toolCall, found.tokenEstimate], [[], [], null, 0]);
    }
    await refused(app, "/api/search?q=lantern&shelf=product", 400, "bad-request");
    for (const path of ["/api/sources/shape-up", "/api/sources/shape-up/structure", "/api/sources/shape-up/chunks"]) {
      await refused(app, path, 404, "not-found");
    }
    await refused(app, "/api/chunks/shape-up%230", 404, "not-found");
  }
});

test("a library from before the catalog tables shows the shelves of the seed file", async (t) => {
  const library = await makeTempLibrary();
  await buildLegacyLibrary(library.dir);
  const app = await startApp(t, library.dir);
  t.after(library.remove);
  const summary = await app.json<LibrarySummary>("/api/library");
  const seed = readSeed();
  assert.deepEqual(
    [summary.indexState, summary.changeId, summary.shelves, summary.sources, summary.lastImport],
    ["legacy", "", seed.shelves.length, seed.sources.length, null],
  );
  assert.equal(summary.chunks, count(library.dir, "chunks"));
  const shelves = await app.json<ShelfView[]>("/api/shelves");
  const source = shelves.flatMap((shelf) => shelf.sources).find((row) => row.slug === "shape-up")!;
  assert.equal(source.chunks, count(library.dir, "chunks where book = 'shape-up'"));
  assert.deepEqual([source.jobId, source.addedAt, source.updatedAt], [null, null, null]);
  const detail = await app.json<SourceDetail>("/api/sources/shape-up");
  assert.deepEqual(detail.origin, { name: null, sha256Prefix: null });
  assert.deepEqual([detail.converter, detail.converterVersion], [null, null]);
  const found = await app.json<SearchResponse>(`/api/search?${query({ q: QUESTION, shelf: "product" })}`);
  assert.ok(found.results.length > 0);
});
