// What the tests of backup, restore and killed runs share: a copy of a template library, the commands as
// a person runs them, the rankings of a library, and other processes that hold it open.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { changeIdOf, indexState, openIndex, type Db } from "../../src/db.ts";
import { makeTempLibrary } from "../fixtures/library.ts";
import { startServer } from "./mcp-client.ts";

export const ROOT = resolve(import.meta.dirname, "../..");
const HOLDER = join(import.meta.dirname, "index-process.ts");
const FROZEN_SERVER = resolve(import.meta.dirname, "../old-server/server.ts");

export const envOf = (library: string, extra: Record<string, string> = {}) => ({
  ...process.env,
  BOOKS_MCP_HOME: library,
  BOOKS_MCP_EMBEDDER: "fake",
  BOOKS_MCP_FAIL_AT: "",
  MODE: "",
  ...extra,
});

function run(library: string, [script, ...args]: string[], extra?: Record<string, string>) {
  return spawnSync(process.execPath, [join(ROOT, script!), ...args], { encoding: "utf8", env: envOf(library, extra) });
}

// For a command that has to succeed.
export function printed(library: string, ...command: string[]): string {
  const result = run(library, command);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

export const cli = (library: string, ...args: string[]) => run(library, ["src/cli.ts", ...args]);

export const killedAt = (library: string, point: string, ...args: string[]) =>
  run(library, ["src/cli.ts", ...args], { BOOKS_MCP_FAIL_AT: point });

export function assertKilled(result: { status: number | null; signal: string | null; stderr: string }): void {
  // Windows has no signals, so a process that kills itself there only shows a failed status.
  if (process.platform === "win32") assert.notEqual(result.status, 0, result.stderr);
  else assert.equal(result.signal, "SIGKILL", result.stderr);
}

export const indexOf = (library: string) => join(library, "db", "books.sqlite");

export function inspect<T>(file: string, read: (db: Db) => T): T {
  const db = openIndex(file);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

export const rowCounts = (db: Db) =>
  ["chunks", "chunks_vec", "chunks_fts"].map(
    (table) => (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n,
  );

export const journalModeOf = (db: Db) =>
  (db.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode;

export const integrityOf = (db: Db) =>
  (db.prepare("pragma integrity_check").get() as { integrity_check: string }).integrity_check;

export const stateOf = (file: string) =>
  inspect(file, (db) => ({ state: indexState(db), changeId: changeIdOf(db), counts: rowCounts(db) }));

type Saved = { shelf: string; query: string; vector: { id: string }[]; hybrid: { id: string }[]; fts: string[] };

// The ids of the three searches of every guarded query. The five lists of a snapshot diff are cuts of them.
export function rankings(library: string) {
  printed(library, "src/snapshot.ts", "save", "rankings");
  const items = JSON.parse(readFileSync(join(library, "snapshots", "rankings.json"), "utf8")) as Saved[];
  assert.ok(items.length > 0 && items.every((item) => item.vector.length > 0));
  const ids = (hits: { id: string }[]) => hits.map((hit) => hit.id);
  return items.map(({ shelf, query, vector, hybrid, fts }) => ({
    shelf,
    query,
    vector: ids(vector),
    hybrid: ids(hybrid),
    fts,
  }));
}

export async function copyOf(t: TestContext, template: string): Promise<string> {
  const library = await makeTempLibrary();
  t.after(library.remove);
  cpSync(template, library.dir, { recursive: true });
  return library.dir;
}

// Runs `backup` and gives the name of the file it made or used again.
export function backUp(library: string): string {
  const result = cli(library, "backup");
  assert.equal(result.status, 0, result.stderr);
  const name = /^backup .*: (\S+\.sqlite)$/m.exec(result.stdout)?.[1];
  assert.ok(name, result.stdout);
  return name;
}

// Cuts most of one book, then chunks and embeds it again, as a person does after an edit.
export function changeIndex(library: string): void {
  const file = join(library, "markdown", "inspired.md");
  writeFileSync(file, readFileSync(file, "utf8").split("\n\n").slice(0, 5).join("\n\n"));
  printed(library, "src/ingest/chunk.ts", "inspired");
  printed(library, "src/ingest/embed.ts", "inspired");
}

// A second process that keeps a connection on the index, or holds the writer lock, until it is stopped.
export async function holdFile(t: TestContext, mode: "read" | "lock", file: string) {
  const child = spawn(process.execPath, [HOLDER, mode, file], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => void child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const line = await lines.next();
    assert.ok(!line.done, "the second process ended early");
    return JSON.parse(line.value) as Record<string, unknown>;
  };
  await next();
  return {
    // For a reader: the rows that its old connection sees now.
    async counts(): Promise<unknown[]> {
      child.stdin.write("count\n");
      const { chunks, vectors, texts } = await next();
      return [chunks, vectors, texts];
    },
    async stop(): Promise<void> {
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;
    },
  };
}

// The server as it was before the catalog, started once and asked the same search again and again.
export async function frozenServer(t: TestContext, library: string) {
  const server = startServer(FROZEN_SERVER, { BOOKS_MCP_HOME: library, BOOKS_MCP_EMBEDDER: "fake" });
  t.after(() => server.close());
  await server.initialize();
  return {
    // "apiary nectar" finds a section that changeIndex removes.
    async search(): Promise<unknown> {
      const { result, error } = await server.request("tools/call", {
        name: "search_product_knowledge",
        arguments: { query: "apiary nectar" },
      });
      assert.equal(error, undefined);
      assert.ok(!(result as { isError?: boolean }).isError, JSON.stringify(result));
      return result;
    },
    close: () => server.close(),
  };
}
