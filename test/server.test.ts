// Characterization tests of the MCP server as it is today. The recordings under test/expected/server/ are
// what later changes are held to, for this server and for the frozen copy of it in test/old-server/.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { buildFixtureLibrary, FIXTURE_SOURCES, makeTempLibrary } from "./fixtures/library.ts";
import { matchesRecorded, stableJson } from "./helpers/expected.ts";
import { startServer, type Answered, type Call } from "./helpers/mcp-client.ts";

const SERVER = resolve(import.meta.dirname, "../src/server.ts");

const TOOL_NAMES = [
  "search_product_knowledge",
  "search_posthog_knowledge",
  "search_system_design_knowledge",
  "search_grokking_knowledge",
  "search_typescript_knowledge",
  "search_ai_knowledge",
  "search_inventory_pricing_knowledge",
];

// The instructions are longer than 4,096 characters today. This is the exact "before" number for the
// change that shortens them.
const INSTRUCTIONS_LENGTH = 5996;

const product = (input: Record<string, unknown>): Call => ({ name: "search_product_knowledge", arguments: input });
const QUERY = "depot headway terminus";

// One call of each tool with the default limit, then other inputs of one tool. The test of the frozen
// copy reads this list back from the recording.
const CALLS: Record<string, Call> = {
  product: product({ query: QUERY }),
  posthog: { name: "search_posthog_knowledge", arguments: { query: "funnels and retention" } },
  systemDesign: { name: "search_system_design_knowledge", arguments: { query: "replication and partitioning" } },
  grokking: { name: "search_grokking_knowledge", arguments: { query: "design a link shortener" } },
  typescript: { name: "search_typescript_knowledge", arguments: { query: "event loop and streams" } },
  ai: { name: "search_ai_knowledge", arguments: { query: "bisque cone soak" } },
  inventoryPricing: { name: "search_inventory_pricing_knowledge", arguments: { query: "safety stock levels" } },
  oneBook: product({ query: "hawser splice bollard", book: "shape-up" }),
  limitTen: product({ query: QUERY, limit: 10 }),
  limitOne: product({ query: QUERY, limit: 1 }),
  // Bad input: a book of another shelf, and a query below the two character minimum.
  bookOfAnotherShelf: product({ query: QUERY, book: "ai-engineering" }),
  oneCharacterQuery: product({ query: "a" }),
};

// The fixture has sources on these two shelves only.
const PRODUCT_BOOKS = ["shape-up", "inspired", "lean-analytics"];
const AI_BOOKS: string[] = FIXTURE_SOURCES.filter((slug) => !PRODUCT_BOOKS.includes(slug));

describe("the MCP server", () => {
  let library: Awaited<ReturnType<typeof makeTempLibrary>>;
  let env: Record<string, string>;
  let server: ReturnType<typeof startServer>;
  let initialized: Record<string, unknown>;
  let listed: { tools: { name: string }[] };
  let answers: Record<string, Answered>;

  before(async () => {
    library = await makeTempLibrary();
    await buildFixtureLibrary(library.dir);
    env = { BOOKS_MCP_HOME: library.dir, BOOKS_MCP_EMBEDDER: "fake" };
    server = startServer(SERVER, env);
    initialized = await server.initialize();
    listed = (await server.request("tools/list")).result as typeof listed;
    answers = await server.callEach(CALLS);
  });

  after(async () => {
    await server?.close();
    await library?.remove();
  });

  const textsOf = (label: string) =>
    (answers[label]!.result as { content: { text: string }[] }).content.map((block) => block.text);

  test("answers initialize as recorded", async () => {
    const { instructions, ...rest } = initialized;
    await matchesRecorded("server/initialize.json", stableJson(rest));
    await matchesRecorded("server/instructions.txt", instructions as string);
  });

  test("has instructions longer than 4,096 characters", () => {
    const { length } = initialized.instructions as string;
    assert.ok(length > 4096);
    assert.equal(length, INSTRUCTIONS_LENGTH);
  });

  test("lists seven tools, as recorded", async () => {
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      TOOL_NAMES,
    );
    await matchesRecorded("server/tools-list.json", stableJson(listed));
  });

  test("answers each call as recorded", async () => {
    await matchesRecorded("server/tool-calls.json", stableJson(answers));
  });

  test("starts every passage with its Source line", () => {
    const passageCalls: [string, string[], number][] = [
      ["product", PRODUCT_BOOKS, 5],
      ["ai", AI_BOOKS, 5],
      ["oneBook", ["shape-up"], 5],
      ["limitTen", PRODUCT_BOOKS, 10],
      ["limitOne", PRODUCT_BOOKS, 1],
    ];
    for (const [label, books, count] of passageCalls) {
      const texts = textsOf(label);
      assert.equal(texts.length, count, label);
      for (const text of texts) assert.ok(books.includes(/^Source: (\S+)/.exec(text)?.[1] ?? ""), `${label}: ${text}`);
    }
  });

  test("finds nothing on the shelves that have no source", () => {
    for (const label of ["posthog", "systemDesign", "grokking", "typescript", "inventoryPricing"]) {
      assert.deepEqual(textsOf(label), ["No passages found."], label);
    }
  });

  test("answers tools/list in under 3 seconds from its start", async (t) => {
    const start = performance.now();
    const fresh = startServer(SERVER, env);
    t.after(() => fresh.close());
    await fresh.initialize();
    const { result } = await fresh.request("tools/list");
    const ms = performance.now() - start;
    assert.ok(result);
    t.diagnostic(`tools/list answered ${ms.toFixed(0)} ms after the start`);
    assert.ok(ms < 3000, `${ms} ms`);
  });

  test("exits with code 0 in under 5 seconds when its input ends", async (t) => {
    const fresh = startServer(SERVER, env);
    t.after(() => fresh.close());
    await fresh.initialize();
    // A search first, so the server has its index open when the input ends.
    await fresh.callEach({ product: CALLS.product! });
    const { code, ms } = await fresh.close();
    t.diagnostic(`exit ${ms.toFixed(0)} ms after the end of input`);
    assert.equal(code, 0);
    assert.ok(ms < 5000, `${ms} ms`);
  });
});
