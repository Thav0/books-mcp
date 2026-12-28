// The tool that proposes a golden question, as an AI client sees it: a real server over its own pipes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { changeIdOf, openAppDatabase, openIndex } from "../src/db.ts";
import { listProposals } from "../src/quality/golden.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { startServer } from "./helpers/mcp-client.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SERVER = join(ROOT, "src", "server.ts");
const TOOL = "propose_golden_question";
const QUESTION = "Which lens does the keeper polish?";
// The names of the tools as they were recorded before this one existed.
const RECORDED_NAMES = (
  JSON.parse(readFileSync(join(import.meta.dirname, "expected", "server-v2", "tools-list.json"), "utf8")) as {
    tools: { name: string }[];
  }
).tools.map((tool) => tool.name);

type Tool = { name: string; description: string; inputSchema: { properties: Record<string, object>; required?: string[] } };
type Result = { content: { text: string }[]; isError?: boolean };
type Server = ReturnType<typeof startServer>;

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(async () => {
  await template?.remove();
});

// A copy of the fixture library for one case. Its servers are closed before it is removed.
async function workspace(t: TestContext) {
  const library = await makeTempLibrary();
  const servers: Server[] = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    await library.remove();
  });
  cpSync(template.dir, library.dir, { recursive: true });
  const env = { BOOKS_MCP_HOME: library.dir, BOOKS_MCP_EMBEDDER: "fake" };
  const settings = join(library.dir, "settings.json");
  let written = 0;
  return {
    env,
    index: join(library.dir, "db", "books.sqlite"),
    appFile: join(library.dir, "db", "app.sqlite"),
    questions: join(library.dir, "eval", "questions.jsonl"),
    set(value: object) {
      writeFileSync(settings, JSON.stringify(value));
      // The server reads the file again when its time changes, so each write gets a time of its own.
      const time = new Date(Date.UTC(2030, 0, 1, 0, 0, ++written));
      utimesSync(settings, time, time);
    },
    async start() {
      const server = startServer(SERVER, env);
      servers.push(server);
      const { instructions } = await server.initialize();
      return Object.assign(server, { instructions: instructions as string });
    },
  };
}

const toolsOf = async (server: Server) => ((await server.request("tools/list")).result as { tools: Tool[] }).tools;
const namesOf = async (server: Server) => (await toolsOf(server)).map((tool) => tool.name);

async function call(server: Server, input: object) {
  const { result, error } = await server.request("tools/call", { name: TOOL, arguments: input });
  assert.ok(result, JSON.stringify(error));
  const { content, isError = false } = result as Result;
  return { texts: content.map((block) => block.text), isError };
}

function proposalsOf(appFile: string) {
  const db = openAppDatabase(appFile);
  try {
    return listProposals(db);
  } finally {
    db.close();
  }
}

test("the tool is there only while the settings ask for it, and it is the last one", async (t) => {
  const library = await workspace(t);
  const server = await library.start();
  const off = await toolsOf(server);
  assert.deepEqual(off.map((tool) => tool.name), RECORDED_NAMES);
  // With the setting off, the server does not know the tool at all.
  const unknown = await server.request("tools/call", { name: TOOL, arguments: { question: QUESTION, book: "shape-up" } });
  assert.ok(unknown.error || (unknown.result as Result).isError, JSON.stringify(unknown));
  assert.equal(proposalsOf(library.appFile).length, 0);

  library.set({ proposeQuestions: true });
  const on = await toolsOf(server);
  assert.deepEqual(on.map((tool) => tool.name), [...RECORDED_NAMES, TOOL]);
  assert.deepEqual(on.slice(0, -1), off);
  const tool = on.at(-1)!;
  assert.match(tool.description, /a source of this library should answer/);
  assert.match(tool.description, /The owner decides whether it is kept/);
  assert.match(tool.description, /changes nothing in the library/);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["question", "book", "heading", "note"]);
  assert.deepEqual(tool.inputSchema.required, ["question", "book"]);
  const limits = tool.inputSchema.properties as Record<string, { minLength?: number; maxLength?: number }>;
  assert.equal(limits.question!.minLength, 5);
  assert.equal(limits.question!.maxLength, 300);
  assert.equal(limits.heading!.maxLength, 200);
  assert.equal(limits.note!.maxLength, 300);

  library.set({ proposeQuestions: false });
  assert.deepEqual(await toolsOf(server), off);
  // A server that starts with the setting on has the same instructions.
  library.set({ proposeQuestions: true });
  const second = await library.start();
  assert.deepEqual(await namesOf(second), [...RECORDED_NAMES, TOOL]);
  assert.equal(second.instructions, server.instructions);
});

test("a shelf that is added while the tool is there comes before the last two tools", async (t) => {
  const library = await workspace(t);
  library.set({ proposeQuestions: true });
  const server = await library.start();
  assert.deepEqual(await namesOf(server), [...RECORDED_NAMES, TOOL]);

  const module = (name: string) => JSON.stringify(pathToFileURL(join(ROOT, "src", name)).href);
  const script = `import { addShelf, changeCatalog } from ${module("catalog.ts")};
    import { openDatabase } from ${module("db.ts")};
    const db = openDatabase();
    changeCatalog(db, () => addShelf(db, { id: "tides", toolName: "search_tide_knowledge", title: "Tides",
      description: "Search the tide charts.", guarded: false }));
    db.close();`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...library.env },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await namesOf(server), [...RECORDED_NAMES.slice(0, -1), "search_tide_knowledge", "list_library", TOOL]);
});

test("a call stores a proposal and changes neither the question file nor the index", async (t) => {
  const library = await workspace(t);
  library.set({ proposeQuestions: true });
  const server = await library.start();
  const state = () => {
    const db = openIndex(library.index, { readOnly: true });
    try {
      return { changeId: changeIdOf(db), index: readFileSync(library.index), questions: readFileSync(library.questions) };
    } finally {
      db.close();
    }
  };
  const before = state();

  const answer = await call(server, { question: ` ${QUESTION} `, book: "shape-up", heading: "Lighthouse logs", note: "Why" });
  assert.equal(answer.isError, false);
  assert.equal(answer.texts.length, 1);
  assert.match(answer.texts[0]!, /owner approves or rejects/);
  assert.doesNotMatch(answer.texts[0]!, /[\n/\\]|\.sqlite|\.jsonl/);
  assert.deepEqual(
    proposalsOf(library.appFile).map(({ id: _, at: __, ...rest }) => rest),
    [{ clientName: "test", question: QUESTION, book: "shape-up", heading: "Lighthouse logs", note: "Why", state: "proposed" }],
  );

  const refusals: [object, RegExp][] = [
    [{ question: QUESTION, book: "coral-atlas" }, /^that source is not in the library\.$/],
    [{ question: QUESTION.toUpperCase(), book: "shape-up" }, /already waits/],
    // One that the question file of the fixture library already holds.
    [{ question: "hawser splice bollard", book: "shape-up" }, /already has this question/],
    [{ question: "Two\nlines of a question?", book: "shape-up" }, /must be one line/],
    [{ question: "why?", book: "shape-up" }, /question/],
  ];
  for (const [input, message] of refusals) {
    const refused = await call(server, input);
    assert.equal(refused.isError, true, JSON.stringify(input));
    assert.match(refused.texts[0]!, message);
  }
  assert.equal(proposalsOf(library.appFile).length, 1);
  assert.deepEqual(state(), before);

  // The call log holds these calls as it holds the others.
  const db = openAppDatabase(library.appFile);
  try {
    const rows = db.prepare("select client_name, tool, query, book, limit_n, hits from mcp_calls order by id").all();
    assert.equal(rows.length, 1 + refusals.length);
    assert.deepEqual(
      { ...rows[0] },
      { client_name: "test", tool: TOOL, query: null, book: "shape-up", limit_n: null, hits: 0 },
    );
  } finally {
    db.close();
  }
});

test("a failure that is not a refusal gives one plain line with no path", async (t) => {
  const library = await workspace(t);
  library.set({ proposeQuestions: true });
  const server = await library.start();
  // A line that is not JSON stops the look for the same question.
  const before = readFileSync(library.questions, "utf8");
  writeFileSync(library.questions, `${before}not a line of JSON\n`);
  const broken = await call(server, { question: QUESTION, book: "shape-up" });
  assert.deepEqual(broken, { texts: ["the proposal could not be saved. The owner has to look at the library."], isError: true });
  writeFileSync(library.questions, before);

  // An app database that cannot be written. Windows has no such mode for a folder, but it has one for a file.
  assert.equal((await call(server, { question: QUESTION, book: "shape-up" })).isError, false);
  assert.ok(existsSync(library.appFile));
  chmodSync(library.appFile, 0o444);
  try {
    const readOnly = await call(server, { question: "Who rings the harbour bell?", book: "shape-up" });
    // A user with all rights can still write the file.
    if (process.getuid?.() !== 0) assert.deepEqual(readOnly, broken);
  } finally {
    chmodSync(library.appFile, 0o644);
  }
  // The server is still there.
  assert.deepEqual(await namesOf(server), [...RECORDED_NAMES, TOOL]);
});
