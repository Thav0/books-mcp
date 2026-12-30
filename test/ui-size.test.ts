// What the app server hands out: what the page loads before it can draw stays small, nothing in the page needs
// more than the policy of the server allows, and each screen but the first comes on its own.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { formatBytes } from "../ui/src/lib/format.ts";
import { ROOT } from "./helpers/library-commands.ts";

const LIMIT = 200 * 1024;
const LAZY_VIEWS = ["imports", "item", "search", "quality", "connect", "activity", "settings"];

test("the screen is small, has nothing inline and loads each other view on its own", async (t) => {
  const out = await mkdtemp(join(tmpdir(), "books-mcp-screen-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const ui = join(ROOT, "ui");
  const vite = join(dirname(createRequire(join(ui, "package.json")).resolve("vite/package.json")), "bin/vite.js");
  await promisify(execFile)(process.execPath, [vite, "build", "--outDir", out, "--emptyOutDir", "--manifest"], {
    cwd: ui,
    env: { ...process.env, NODE_ENV: "production" },
  });

  const page = readFileSync(join(out, "index.html"), "utf8");
  const scripts = [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  for (const [, attributes, content] of scripts) {
    assert.match(attributes!, /\ssrc="/, "a script with no file of its own");
    assert.equal(content!.trim(), "", "a script with content of its own");
  }
  assert.doesNotMatch(page, /<style\b/);

  const preloads = [...page.matchAll(/<link\b[^>]*rel="modulepreload"[^>]*>/g)].map(([tag]) => /\shref="([^"]+)"/.exec(tag)![1]!);
  const named = [...scripts.map(([, attributes]) => /\ssrc="([^"]+)"/.exec(attributes!)![1]!), ...preloads];
  assert.ok(named.some((file) => file.startsWith("/assets/")), "the page names no script of the app");
  const weight = named.reduce((sum, file) => sum + gzipSync(readFileSync(join(out, file))).length, 0);
  t.diagnostic(`${named.join(", ")} weigh ${formatBytes(weight)} after gzip`);
  assert.ok(weight < LIMIT, `the first load weighs ${formatBytes(weight)}, the limit is ${formatBytes(LIMIT)}`);

  const manifest = JSON.parse(readFileSync(join(out, ".vite/manifest.json"), "utf8")) as Record<
    string,
    { file: string; isDynamicEntry?: boolean }
  >;
  const files = LAZY_VIEWS.map((view) => {
    const entry = manifest[`src/${view}/index.tsx`];
    assert.ok(entry?.isDynamicEntry, `${view} is not loaded on its own`);
    assert.ok(existsSync(join(out, entry.file)), `${view} has no file`);
    return entry.file;
  });
  assert.equal(new Set(files).size, LAZY_VIEWS.length);
});
