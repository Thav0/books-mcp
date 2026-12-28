// The frozen copy under test/old-server/ stands for a server process that started before the index got
// its catalog. It has to go on answering as the server of that time did, so it is held to the recordings
// under test/expected/server/, which that server made. Nothing records into that folder any more.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { stableJson } from "./helpers/expected.ts";
import { startServer, type Call } from "./helpers/mcp-client.ts";

const SERVER = resolve(import.meta.dirname, "old-server/server.ts");

const recorded = (name: string) => readFile(resolve(import.meta.dirname, "expected/server", name), "utf8");

// While the recordings are being written there is nothing finished to compare with.
const skip = process.env.BOOKS_MCP_RECORD === "1" && "a recording run has nothing to compare with yet";

describe("the frozen server", () => {
  let library: Awaited<ReturnType<typeof makeTempLibrary>>;
  let server: ReturnType<typeof startServer>;

  before(async () => {
    library = await makeTempLibrary();
    await buildFixtureLibrary(library.dir);
    server = startServer(SERVER, { BOOKS_MCP_HOME: library.dir, BOOKS_MCP_EMBEDDER: "fake" });
    await server.initialize();
  });

  after(async () => {
    await server?.close();
    await library?.remove();
  });

  test("lists the same tools as today's server", { skip }, async () => {
    const { result } = await server.request("tools/list");
    assert.equal(stableJson(result), await recorded("tools-list.json"));
  });

  test("answers every recorded call as today's server", { skip }, async () => {
    const expected = await recorded("tool-calls.json");
    const calls = JSON.parse(expected) as Record<string, Call>;
    // A recording that lost its calls must not pass.
    assert.equal(new Set(Object.values(calls).map((call) => call.name)).size, 7);
    assert.equal(stableJson(await server.callEach(calls)), expected);
  });

  test("exits with code 0 when its input ends", async () => {
    const { code } = await server.close();
    assert.equal(code, 0);
  });
});

test("the frozen server does not start without BOOKS_MCP_HOME", () => {
  const result = spawnSync(process.execPath, [SERVER], {
    encoding: "utf8",
    input: "",
    timeout: 10_000,
    env: { ...process.env, BOOKS_MCP_HOME: "" },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /needs BOOKS_MCP_HOME/);
});
