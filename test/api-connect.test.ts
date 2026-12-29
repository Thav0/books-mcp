// The connect page of the app: what a client is told, the cards to copy, the test of the connection and the
// call log, on a copy of the invented library.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { clientCards } from "../src/app/client-cards.ts";
import type { CallRow, ConnectInfo, ConnectTest } from "../src/app/contract.ts";
import { probeServer } from "../src/app/mcp-probe.ts";
import { readCatalog } from "../src/catalog.ts";
import { buildInstructions } from "../src/mcp.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { startApp, startAppOnCopy } from "./helpers/app.ts";
import { indexOf, inspect, ROOT } from "./helpers/library-commands.ts";

const SERVER = join(ROOT, "src", "server.ts");
// A JSON or TOML string doubles the backslashes of a Windows path.
const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
const steps = (rows: ConnectTest["rows"]) => rows.map((row) => [row.step, row.ok]);

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

test("the connect page says what a client is told, with a card for each program", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const info = await app.json<ConnectInfo>("/api/connect");
  const catalog = inspect(indexOf(library), readCatalog);

  assert.deepStrictEqual(info.server, {
    name: "product-books",
    command: process.execPath,
    args: [SERVER],
    env: { BOOKS_MCP_HOME: library },
  });
  assert.deepStrictEqual(
    info.tools.map((tool) => tool.name),
    [...catalog.shelves.map((shelf) => shelf.toolName), "list_library"],
  );
  assert.ok(info.tools.every((tool) => tool.chars > 0 && tool.chars === tool.description.length));
  assert.equal(info.instructions.text, buildInstructions(catalog));
  assert.equal(info.instructions.chars, info.instructions.text.length);
  assert.equal(info.instructions.limit, 4096);
  assert.ok(info.instructions.chars <= 4096);
  assert.deepStrictEqual([info.lastCall, info.callsLastDay, info.callLog], [null, 0, true]);

  assert.deepStrictEqual(
    info.clients.map((card) => [card.id, card.snippet.format, card.reloadsTools]),
    [
      ["claude-code", "command", "yes"],
      ["claude-desktop", "json", "unknown"],
      ["cursor", "json", "unknown"],
      ["vscode", "json", "varies"],
      ["codex", "toml", "no"],
      ["gemini-cli", "json", "unknown"],
      ["zed", "json", "yes"],
      ["other", "json", "unknown"],
    ],
  );
  const keys: string[] = [];
  for (const { id, snippet, steps: how } of info.clients) {
    const written = snippet.format === "command" ? (path: string) => path : escaped;
    for (const part of [SERVER, library, "BOOKS_MCP_HOME"]) {
      assert.ok(snippet.text.includes(written(part)), `${id}: ${part} is not in the text`);
    }
    assert.ok(how.length === 2 || how.length === 3, id);
    if (snippet.format !== "json") continue;
    const [[key, servers]] = Object.entries(JSON.parse(snippet.text) as Record<string, object>) as [[string, object]];
    keys.push(key);
    const entry = { command: process.execPath, args: [SERVER], env: { BOOKS_MCP_HOME: library } };
    // Only this card names the type of the server, as the docs of its program show it.
    assert.deepStrictEqual(servers, { "product-books": id === "vscode" ? { type: "stdio", ...entry } : entry });
  }
  assert.deepStrictEqual(keys, ["mcpServers", "mcpServers", "mcpServers", "mcpServers", "context_servers", "mcpServers"]);
  // A card that was not read against the docs of its program says so.
  const notes = Object.fromEntries(info.clients.map((card) => [card.id, card.note]));
  for (const id of ["cursor", "codex"]) assert.match(notes[id] ?? "", /was not checked against the docs/, id);
  for (const id of ["claude-code", "claude-desktop", "gemini-cli", "zed", "other"]) assert.equal(notes[id], null, id);
  assert.deepStrictEqual(info.clients.find((card) => card.id === "zed")!.configPath, { mac: null, windows: null });

  const [command, toml] = [info.clients[0]!.snippet.text, info.clients[4]!.snippet.text];
  assert.ok(command.startsWith("claude mcp add --scope user --env "), command);
  // The transport ends the list of variables, so the name of the server is not read as one of them.
  assert.ok(command.indexOf("BOOKS_MCP_HOME") < command.indexOf(" --transport stdio product-books -- "), command);
  assert.ok(command.includes(" --transport stdio product-books -- "), command);
  assert.ok(toml.startsWith(`[mcp_servers.product-books]\ncommand = ${JSON.stringify(process.execPath)}\n`), toml);
  assert.ok(toml.includes(`[mcp_servers.product-books.env]\nBOOKS_MCP_HOME = ${JSON.stringify(library)}`), toml);
});

test("a card leaves an empty environment out, and quotes a path with a space", () => {
  const cards = clientCards({ name: "product-books", command: "/n/node", args: ["/a b/server.ts"], env: {} });
  for (const { id, snippet } of cards) assert.doesNotMatch(snippet.text, /env/, id);
  const quoted = process.platform === "win32" ? '"/a b/server.ts"' : "'/a b/server.ts'";
  assert.equal(cards[0]!.snippet.text, `claude mcp add --scope user --transport stdio product-books -- /n/node ${quoted}`);
});

test("the test of the connection runs one search, and the call log shows it", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const connectionTest = () => app.json<ConnectTest>("/api/connect/test", { method: "POST" });
  const calls = (query = "") => app.json<CallRow[]>(`/api/connect/calls${query}`);
  const { tools } = await app.json<ConnectInfo>("/api/connect");

  const { rows } = await connectionTest();
  assert.deepStrictEqual(steps(rows), [["start", true], ["tools", true], ["search", true]]);
  assert.equal(rows[1]!.detail, `${tools.length} tools`);
  // A count and nothing else: no text of a passage.
  assert.match(rows[2]!.detail, /^[1-9]\d* passages?$/);

  const [first] = await calls();
  assert.equal(first!.tool, tools[0]!.name);
  assert.equal(first!.clientName, "books-mcp-app");
  assert.equal(first!.query, "how do we check this connection");
  assert.ok(first!.hits > 0 && first!.limit !== null && first!.book === null);
  const info = await app.json<ConnectInfo>("/api/connect");
  assert.deepStrictEqual(info.lastCall, first);
  assert.equal(info.callsLastDay, 1);

  await connectionTest();
  const both = await calls();
  assert.equal(both.length, 2);
  assert.ok(both[0]!.id > first!.id, "the newest call is not first");
  assert.deepStrictEqual(await calls("?limit=1"), [both[0]]);
  assert.equal((await calls("?limit=9000")).length, 2);
  assert.equal((await app.api("/api/connect/calls?limit=no")).status, 400);

  assert.equal((await app.api("/api/connect/calls", { method: "DELETE" })).status, 204);
  assert.deepStrictEqual(await calls(), []);

  writeFileSync(join(library, "settings.json"), JSON.stringify({ callLog: false }));
  assert.deepStrictEqual(steps((await connectionTest()).rows), [["start", true], ["tools", true], ["search", true]]);
  assert.deepStrictEqual(await calls(), []);
  assert.equal((await app.json<ConnectInfo>("/api/connect")).callLog, false);
});

test("with no index the server still starts and lists its one tool", async (t) => {
  const empty = await makeTempLibrary();
  writeFileSync(join(empty.dir, ".fixture-library"), "");
  const app = await startApp(t, empty.dir);
  t.after(empty.remove);

  const { rows } = await app.json<ConnectTest>("/api/connect/test", { method: "POST" });
  assert.deepStrictEqual(steps(rows), [["start", true], ["tools", true], ["search", false]]);
  assert.equal(rows[1]!.detail, "1 tool");
  assert.equal(rows[2]!.detail, "there is no search tool to try, because the library has no shelf yet");
  const info = await app.json<ConnectInfo>("/api/connect");
  assert.deepStrictEqual(info.tools.map((tool) => tool.name), ["list_library"]);
  assert.equal(info.instructions.text, buildInstructions({ shelves: [], sources: [] }));
});

// A server that writes its process id and stays alive after its input ends. In the mode `refuse` it answers
// initialize and refuses the rest, and in the mode `silent` it answers nothing.
const STUCK_SERVER = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [pidFile, mode] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid));
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (mode === "silent" || id === undefined) return;
  const answer = method === "initialize" ? { result: {} } : { error: { code: -1, message: "made-up words" } };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
});
setInterval(() => {}, 1000);
`;

async function probeStuck(t: TestContext, mode: "refuse" | "silent", stepMs?: number) {
  const folder = await makeTempLibrary();
  const script = join(folder.dir, "stuck-server.mjs");
  const pidFile = join(folder.dir, "pid");
  writeFileSync(script, STUCK_SERVER);
  let pid = 0;
  // A failed case must not leave the server behind.
  t.after(async () => {
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
    await folder.remove();
  });

  const { rows } = await probeServer({ command: process.execPath, args: [script, pidFile, mode], env: {} }, stepMs);
  assert.ok(existsSync(pidFile), "the server did not start");
  pid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the server still runs");
  return rows.map((row) => [row.step, row.ok, row.detail]);
}

test("a step that fails leaves the later ones not run, and the server is ended", async (t) => {
  assert.deepStrictEqual(await probeStuck(t, "refuse"), [
    ["start", true, "started"],
    ["tools", false, "the server answered tools/list with an error"],
    ["search", false, "not run"],
  ]);
  assert.deepStrictEqual(await probeStuck(t, "silent", 5_000), [
    ["start", false, "the server gave no answer in 5 seconds"],
    ["tools", false, "not run"],
    ["search", false, "not run"],
  ]);
});
