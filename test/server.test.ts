// The MCP server as an AI client sees it. The recordings under test/expected/server/ were made by the server
// that had its lists as constants, and they are what the tool names and the passages are held to. The ones
// under test/expected/server-v2/ are what this server answers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  BUSY_TIMEOUT_MS,
  copyIndexTo,
  openAppDatabase,
  openIndex,
  replaceIndexFrom,
  touchChangeId,
} from "../src/db.ts";
import { buildFixtureLibrary, buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { matchesRecorded, stableJson } from "./helpers/expected.ts";
import { startServer, type Answered, type Call } from "./helpers/mcp-client.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SERVER = join(ROOT, "src", "server.ts");
const QUERY = "depot headway terminus";
const EMPTY = "A local library of books and courses. It is empty: no source has been imported yet. Call list_library to check again.";
const NEWER = "the library was updated by a newer version. Connect the server again.";
const BLOCK = /^(Source: [^\n]*)\n\n<passage id="([0-9a-f]+)-(\d+)">\n([\s\S]*)\n<\/passage>$/;

type Tool = { name: string; description: string };
type Result = { content: { type: string; text: string }[]; isError?: boolean };
type Server = ReturnType<typeof startServer>;

const recorded = (name: string) => readFileSync(join(import.meta.dirname, "expected", "server", name), "utf8");
const RECORDED_TOOLS = (JSON.parse(recorded("tools-list.json")) as { tools: Tool[] }).tools;
const RECORDED_ANSWERS = JSON.parse(recorded("tool-calls.json")) as Record<string, Answered>;
const RECORDED_CALLS: Record<string, Call> = Object.fromEntries(
  Object.entries(RECORDED_ANSWERS).map(([label, { name, arguments: input }]) => [label, { name, arguments: input }]),
);

// Built once and copied for every case.
let legacy: Awaited<ReturnType<typeof makeTempLibrary>>;
let migrated: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  legacy = await makeTempLibrary();
  await buildLegacyLibrary(legacy.dir);
  migrated = await makeTempLibrary();
  await buildFixtureLibrary(migrated.dir);
});
after(async () => {
  await legacy?.remove();
  await migrated?.remove();
});

// A library of its own for one case. Its servers are closed before it is removed.
async function workspace(t: TestContext, template?: string) {
  const library = await makeTempLibrary();
  const servers: Server[] = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    await library.remove();
  });
  if (template) cpSync(template, library.dir, { recursive: true });
  else writeFileSync(join(library.dir, ".fixture-library"), "");
  const env = { BOOKS_MCP_HOME: library.dir, BOOKS_MCP_EMBEDDER: "fake" };
  return {
    dir: library.dir,
    env,
    index: join(library.dir, "db", "books.sqlite"),
    log: join(library.dir, "db", "app.sqlite"),
    async start() {
      const server = startServer(SERVER, env);
      servers.push(server);
      const { instructions } = await server.initialize();
      return Object.assign(server, { instructions: instructions as string });
    },
  };
}

async function call(server: Server, name: string, input: object = {}) {
  const { result, error } = await server.request("tools/call", { name, arguments: input });
  assert.ok(result, JSON.stringify(error));
  const { content, isError = false } = result as Result;
  return { texts: content.map((block) => block.text), isError };
}

const toolsOf = async (server: Server) => ((await server.request("tools/list")).result as { tools: Tool[] }).tools;
const namesOf = async (server: Server) => (await toolsOf(server)).map((tool) => tool.name);

function run(env: Record<string, string>, ...args: string[]): void {
  const result = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(result.status, 0, result.stderr);
}

// A second process that changes the catalog, as the commands of a library do.
function changeInSecondProcess(env: Record<string, string>, change: string): void {
  const module = (name: string) => JSON.stringify(pathToFileURL(join(ROOT, "src", name)).href);
  run(
    env,
    "--input-type=module",
    "--eval",
    `import { addShelf, addSource, changeCatalog } from ${module("catalog.ts")};
     import { openDatabase } from ${module("db.ts")};
     const db = openDatabase();
     changeCatalog(db, () => { ${change} });
     db.close();`,
  );
}

function setMeta(index: string, key: string, value: string): void {
  const db = openIndex(index);
  try {
    db.prepare("insert or replace into meta (key, value) values (?, ?)").run(key, value);
  } finally {
    db.close();
  }
}

type LogRow = {
  at: string;
  client_name: string;
  client_version: string;
  tool: string;
  query: string | null;
  book: string | null;
  limit_n: number | null;
  hits: number;
  ms: number;
};

function logRows(log: string): LogRow[] {
  const db = openAppDatabase(log);
  try {
    return db.prepare("select * from mcp_calls order by id").all() as LogRow[];
  } finally {
    db.close();
  }
}

for (const kind of ["legacy", "migrated"] as const) {
  describe(`the MCP server on a ${kind} library`, () => {
    const template = () => (kind === "legacy" ? legacy : migrated).dir;

    test("lists the seven tools of before, byte for byte, and then list_library", async (t) => {
      const server = await (await workspace(t, template())).start();
      const listed = (await toolsOf(server)).map(({ name, description }) => ({ name, description }));
      assert.deepEqual(
        listed.slice(0, 7),
        RECORDED_TOOLS.map(({ name, description }) => ({ name, description })),
      );
      assert.deepEqual(
        listed.slice(7).map((tool) => tool.name),
        ["list_library"],
      );
    });

    test("with wrapPassages off, answers as the server of before", async (t) => {
      const library = await workspace(t, template());
      writeFileSync(join(library.dir, "settings.json"), JSON.stringify({ wrapPassages: false }));
      const answers = await (await library.start()).callEach(RECORDED_CALLS);

      assert.equal(Object.keys(answers).length, 12);
      for (const [label, answer] of Object.entries(answers)) {
        if (label !== "bookOfAnotherShelf") assert.equal(stableJson(answer), stableJson(RECORDED_ANSWERS[label]), label);
      }
      const wrong = answers.bookOfAnotherShelf!.result as Result;
      assert.equal(wrong.isError, true);
      assert.match(
        wrong.content[0]!.text,
        /^search_product_knowledge has no source "ai-engineering"\. Valid slugs: shape-up, inspired, .*lean-analytics\. "ai-engineering" is on another shelf: call search_ai_knowledge\.$/,
      );
    });

    test("wraps each passage under its Source line of before, with a new id for each call", async (t) => {
      const server = await (await workspace(t, template())).start();
      const ids: string[] = [];
      for (const label of ["product", "ai", "oneBook", "limitTen", "limitOne"]) {
        const { texts } = await call(server, RECORDED_CALLS[label]!.name, RECORDED_CALLS[label]!.arguments);
        const unwrapped = (RECORDED_ANSWERS[label]!.result as Result).content.map((block) => block.text);
        assert.equal(texts.length, unwrapped.length, label);
        const blocks = texts.map((text) => BLOCK.exec(text)!);
        blocks.forEach((block, i) => {
          assert.ok(block, texts[i]);
          assert.equal(`${block[1]}\n\n${block[4]}`, unwrapped[i]);
          assert.deepEqual([block[2], block[3]], [blocks[0]![2], String(i + 1)]);
        });
        ids.push(blocks[0]![2]!);
      }
      assert.equal(new Set(ids).size, ids.length);
    });
  });
}

test("the server answers as recorded for this version", async (t) => {
  const server = await (await workspace(t, migrated.dir)).start();
  const listed = (await server.request("tools/list")).result;
  const list = (input: Record<string, unknown>): Call => ({ name: "list_library", arguments: input });
  const answers = await server.callEach({
    ...RECORDED_CALLS,
    library: list({}),
    oneShelf: list({ shelf: "ai" }),
    shelfWithNoSource: list({ shelf: "posthog" }),
    unknownShelf: list({ shelf: "cooking" }),
    unknownBook: { name: "search_posthog_knowledge", arguments: { query: QUERY, book: "nowhere" } },
  });
  await matchesRecorded("server-v2/instructions.txt", server.instructions);
  await matchesRecorded("server-v2/tools-list.json", stableJson(listed));
  // The random part of a passage id is masked. In JSON the quote before it is escaped.
  const masked = stableJson(answers).replace(/(<passage id=\\")[0-9a-f]+(?=-\d)/g, "$1*");
  await matchesRecorded("server-v2/tool-calls.json", masked);
});

test("starts without an index, and takes up a library that is made while it runs", async (t) => {
  const library = await workspace(t);
  const server = await library.start();
  assert.equal(server.instructions, EMPTY);
  assert.deepEqual(await namesOf(server), ["list_library"]);
  assert.deepEqual(await call(server, "list_library"), {
    texts: ["The library is empty: no source has been imported yet."],
    isError: false,
  });

  await buildFixtureLibrary(library.dir);
  assert.equal((await namesOf(server)).length, 8);
  assert.match((await call(server, "search_product_knowledge", { query: QUERY })).texts[0]!, BLOCK);
});

test("an index of a newer version before the start: the one tool answers that it must be connected again", async (t) => {
  const library = await workspace(t, migrated.dir);
  setMeta(library.index, "schema_version", "3");
  const server = await library.start();
  assert.equal(server.instructions, NEWER);
  assert.deepEqual(await namesOf(server), ["list_library"]);
  assert.deepEqual(await call(server, "list_library"), { texts: [NEWER], isError: true });
});

test("an index of a newer version while the server runs: every tool answers with the message", async (t) => {
  const library = await workspace(t, migrated.dir);
  const server = await library.start();
  const names = await namesOf(server);
  assert.equal(names.length, 8);
  setMeta(library.index, "schema_version", "3");
  for (const name of names) {
    const input = name === "list_library" ? {} : { query: QUERY };
    assert.deepEqual(await call(server, name, input), { texts: [NEWER], isError: true }, name);
  }
  setMeta(library.index, "schema_version", "2");
  assert.equal((await call(server, "search_product_knowledge", { query: QUERY })).isError, false);
});

test("a search that cannot run is an error result, and the server goes on", async (t) => {
  const library = await workspace(t, migrated.dir);
  setMeta(library.index, "embed_model", "another-model");
  const server = await library.start();
  const answer = await call(server, "search_product_knowledge", { query: QUERY });
  assert.equal(answer.isError, true);
  assert.match(answer.texts[0]!, /^the index was embedded with another-model /);
  assert.equal((await call(server, "list_library")).isError, false);
});

test("an index file that is no database does not stop the server", async (t) => {
  const library = await workspace(t);
  mkdirSync(join(library.dir, "db"));
  writeFileSync(library.index, "no database ".repeat(1000));
  const server = await library.start();
  assert.deepEqual(await namesOf(server), ["list_library"]);
  const answer = await call(server, "list_library");
  assert.equal(answer.isError, true);
  assert.match(answer.texts[0]!, /not a database/);
});

test("a source that a second process adds is searched with no restart", async (t) => {
  const library = await workspace(t, migrated.dir);
  const server = await library.start();
  const search = () => call(server, "search_product_knowledge", { query: "soundings reef", book: "tide-atlas" });
  const unknown = await search();
  assert.equal(unknown.isError, true);
  assert.match(unknown.texts[0]!, /has no source "tide-atlas"\. Valid slugs: shape-up, inspired, lean-analytics\.$/);

  writeFileSync(
    join(library.dir, "markdown", "tide-atlas.md"),
    "# Tide Atlas\n\n## Harbour charts\n\nThe warden notes the soundings and the reef each morning.\n",
  );
  run(library.env, "src/ingest/chunk.ts", "tide-atlas");
  changeInSecondProcess(
    library.env,
    `addSource(db, { slug: "tide-atlas", shelfId: "product", title: "Tide Atlas", shortTitle: "Tides",
       kind: "book", localOnly: false, licenceNote: null });`,
  );
  run(library.env, "src/ingest/embed.ts", "tide-atlas");

  const found = await search();
  assert.equal(found.isError, false, found.texts[0]);
  assert.match(found.texts[0]!, /^Source: tide-atlas > Tide Atlas > Harbour charts\n/);
  assert.match(
    (await call(server, "list_library")).texts[0]!,
    /^tide-atlas: Tide Atlas \(shelf product, tool search_product_knowledge\)$/m,
  );
});

test("a shelf that is added, changed or removed while the server runs reaches the client", async (t) => {
  const library = await workspace(t, migrated.dir);
  const server = await library.start();
  const names = await namesOf(server);
  const told = () => server.notifications.some(({ method }) => method === "notifications/tools/list_changed");
  assert.equal(told(), false);

  changeInSecondProcess(
    library.env,
    `addShelf(db, { id: "tides", toolName: "search_tide_knowledge", title: "Tides",
       description: "Search the tide charts.", guarded: false });`,
  );
  // No request is sent while waiting, so only the timer can see the change.
  for (let i = 0; i < 200 && !told(); i++) await sleep(50);
  assert.equal(told(), true);
  const searchNames = names.slice(0, -1);
  assert.deepEqual(await namesOf(server), [...searchNames, "search_tide_knowledge", "list_library"]);
  assert.deepEqual(await call(server, "search_tide_knowledge", { query: QUERY }), {
    texts: ["No passages found."],
    isError: false,
  });

  changeInSecondProcess(
    library.env,
    `db.exec("update shelves set description = 'Search the new tide charts.' where id = 'tides'");
     db.exec("delete from shelves where id = 'posthog'");`,
  );
  const tools = await toolsOf(server);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...searchNames.filter((name) => name !== "search_posthog_knowledge"), "search_tide_knowledge", "list_library"],
  );
  assert.equal(tools.find((tool) => tool.name === "search_tide_knowledge")?.description, "Search the new tide charts.");
});

test("after the index is replaced, the next call answers from the new content", async (t) => {
  const library = await workspace(t, migrated.dir);
  const server = await library.start();
  const fromInspired = async () => {
    const { texts } = await call(server, "search_product_knowledge", { query: "sluice furrow quince drip" });
    return texts.some((text) => text.startsWith("Source: inspired "));
  };
  assert.equal(await fromInspired(), true);

  const prepared = join(library.dir, "prepared.sqlite");
  const live = openIndex(library.index, { readOnly: true });
  try {
    await copyIndexTo(live, prepared);
  } finally {
    live.close();
  }
  const copy = openIndex(prepared);
  try {
    const gone = "select id from chunks where book = 'inspired'";
    copy.exec(`delete from chunks_vec where id in (${gone}); delete from chunks_fts where id in (${gone});
      delete from chunks where book = 'inspired'; delete from sources where slug = 'inspired';`);
    touchChangeId(copy);
  } finally {
    copy.close();
  }
  await replaceIndexFrom(prepared, library.index);

  assert.equal(await fromInspired(), false);
  assert.doesNotMatch((await call(server, "list_library")).texts[0]!, /inspired/);
});

// A search that waited for a writer would take the whole busy timeout. The limit sits far under that, and far
// over the time that a search takes on a busy runner (105 ms was measured on one).
const NO_WAIT_MS = BUSY_TIMEOUT_MS / 5;

test("a writer on the index or on the call log never makes a search wait", async (t) => {
  const library = await workspace(t, migrated.dir);
  const server = await library.start();
  const timed = async () => {
    const start = performance.now();
    const answer = await call(server, "search_product_knowledge", { query: QUERY });
    const ms = performance.now() - start;
    assert.equal(answer.isError, false, answer.texts[0]);
    return ms;
  };
  await timed();

  const writer = openIndex(library.index);
  try {
    writer.exec("begin immediate; update meta set value = value");
    const ms = await timed();
    assert.ok(ms < NO_WAIT_MS, `${ms} ms with a writer on the index`);
  } finally {
    writer.close();
  }

  const rows = logRows(library.log).length;
  const logWriter = openAppDatabase(library.log);
  try {
    logWriter.exec("begin immediate");
    const ms = await timed();
    assert.ok(ms < NO_WAIT_MS, `${ms} ms with a writer on the call log`);
  } finally {
    logWriter.close();
  }
  assert.equal(logRows(library.log).length, rows);
});

test("logs one row for each call, with no passage text", async (t) => {
  const library = await workspace(t, migrated.dir);
  const server = await library.start();
  const names = await namesOf(server);
  assert.equal(names.length, 8);
  const calls = names.map((name, i) => {
    if (name === "list_library") return { name, input: {} };
    const narrowed = name === "search_product_knowledge" ? { book: "shape-up", limit: 3 } : {};
    return { name, input: { query: `${QUERY} ${i}`, ...narrowed } as { query?: string; book?: string; limit?: number } };
  });
  const hits: number[] = [];
  for (const { name, input } of calls) {
    hits.push((await call(server, name, input)).texts.filter((text) => text.startsWith("Source: ")).length);
  }
  // A call that ends in an error result counts too, also one that never reaches its tool.
  await call(server, "search_ai_knowledge", { query: QUERY, book: "nowhere" });
  await call(server, "search_ai_knowledge", { query: "a" });

  const rows = logRows(library.log);
  assert.equal(hits[0], 3);
  assert.deepEqual(
    rows.map((row) => [row.tool, row.query, row.book, row.limit_n, row.hits]),
    [
      ...calls.map(({ name, input }, i) => [
        name,
        input.query ?? null,
        input.book ?? null,
        input.query ? (input.limit ?? 5) : null,
        hits[i],
      ]),
      ["search_ai_knowledge", QUERY, "nowhere", 5, 0],
      ["search_ai_knowledge", "a", null, 5, 0],
    ],
  );
  for (const row of rows) {
    assert.deepEqual([row.client_name, row.client_version], ["test", "0.0.0"]);
    assert.equal(new Date(row.at).toISOString(), row.at);
    assert.ok(row.ms > 0 && row.ms < 10_000, `${row.ms} ms`);
  }

  const logged = JSON.stringify(rows);
  const index = openIndex(library.index, { readOnly: true });
  try {
    for (const { text } of index.prepare("select text from chunks").all() as { text: string }[]) {
      assert.ok(!logged.includes(text.slice(0, 30)), text);
    }
  } finally {
    index.close();
  }
});

test("with callLog off, writes no row", async (t) => {
  const library = await workspace(t, migrated.dir);
  writeFileSync(join(library.dir, "settings.json"), JSON.stringify({ callLog: false }));
  const server = await library.start();
  await call(server, "search_product_knowledge", { query: QUERY });
  assert.equal(existsSync(library.log), false);
});

test("drops rows older than 30 days at the first write of a process", async (t) => {
  const library = await workspace(t, migrated.dir);
  const db = openAppDatabase(library.log);
  try {
    const add = db.prepare("insert into mcp_calls (at, tool, hits, ms) values (?, ?, 0, 1)");
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    add.run(daysAgo(31), "old");
    add.run(daysAgo(29), "recent");
  } finally {
    db.close();
  }
  await call(await library.start(), "list_library");
  assert.deepEqual(
    logRows(library.log).map((row) => row.tool),
    ["recent", "list_library"],
  );
});

test("a settings file that is not JSON means the defaults, and a change holds from the next call", async (t) => {
  const library = await workspace(t, migrated.dir);
  const file = join(library.dir, "settings.json");
  let written = 0;
  // Each write gets a time of its own, because a system with a coarse clock can give two writes the same one.
  const write = (content: string) => {
    writeFileSync(file, content);
    utimesSync(file, ++written, written);
  };
  write("{ not json");
  const server = await library.start();
  const first = async () => (await call(server, "search_product_knowledge", { query: QUERY })).texts[0]!;
  assert.match(await first(), BLOCK);
  assert.equal(logRows(library.log).length, 1);

  write(JSON.stringify({ wrapPassages: false }));
  assert.doesNotMatch(await first(), /<passage/);
  // A value of the wrong type means the default.
  write(JSON.stringify({ wrapPassages: "no", callLog: false }));
  assert.match(await first(), BLOCK);
  assert.equal(logRows(library.log).length, 2);
});

test("answers tools/list soon after its start", async (t) => {
  const library = await workspace(t, migrated.dir);
  const start = performance.now();
  const names = await namesOf(await library.start());
  const ms = performance.now() - start;
  t.diagnostic(`tools/list answered ${ms.toFixed(0)} ms after the start`);
  assert.equal(names.length, 8);
  // A shared runner is too uneven to prove a speed, so there the time is only printed.
  if (!process.env.CI) assert.ok(ms < 300, `${ms} ms`);
});

test("exits with code 0 when its input ends, also right after a call", async (t) => {
  const library = await workspace(t, migrated.dir);
  const idle = await library.start();
  assert.equal((await idle.close()).code, 0);
  const busy = await library.start();
  await call(busy, "search_product_knowledge", { query: QUERY });
  assert.equal((await busy.close()).code, 0);
});
