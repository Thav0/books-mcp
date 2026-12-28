// Recorded outputs. A characterization test compares what the code prints today with a file under
// test/expected/. With BOOKS_MCP_RECORD=1 the file is written instead, which is how a recording is made
// or, after a change that is meant, made again.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const DIR = resolve(import.meta.dirname, "../expected");

export async function matchesRecorded(name: string, actual: string): Promise<void> {
  const file = resolve(DIR, name);
  if (process.env.BOOKS_MCP_RECORD === "1") {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, actual);
    return;
  }
  const expected = await readFile(file, "utf8");
  assert.equal(actual, expected, `the output differs from test/expected/${name}`);
}

// JSON with sorted keys, so a recording does not depend on the order in which an object was built.
export function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, x]) => [k, sort(x)]),
          )
        : v;
  return JSON.stringify(sort(value), null, 2) + "\n";
}
