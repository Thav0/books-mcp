// What the tests of a promote under kills, beside another promote and on a large index share: an import
// that runs to review, a command that runs beside the test, and what a job left in a library.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { openAppDatabase } from "../../src/db.ts";
import { getJob } from "../../src/pipeline/jobs.ts";
import { sections } from "./job-runs.ts";
import { envOf, inspect, printed, ROOT } from "./library-commands.ts";

export const guardOf = (library: string, id: string) => join(library, "tmp", `guard-${id}.sqlite`);

export const recordOf = (library: string, id: string) =>
  JSON.parse(readFileSync(join(library, "jobs", id, "index.json"), "utf8")) as {
    baseChangeId: string | null;
    baseRows: string | null;
    filesSha256: string;
    chunks: number;
  };

export function jobOf(library: string, id: string) {
  const db = openAppDatabase(join(library, "db", "app.sqlite"));
  try {
    return getJob(db, id)!;
  } finally {
    db.close();
  }
}

export const bookRows = (file: string, slug: string) =>
  inspect(file, (db) => (db.prepare("select count(*) as n from chunks where book = ?").get(slug) as { n: number }).n);

// Imports invented text with one chunk for each section, and gives the id of the job that waits for review.
export function importToReview(library: string, slug: string, chunks: number, shelf = "product"): string {
  const input = join(library, `${slug}.md`);
  writeFileSync(input, sections(chunks));
  // Every slug gets the same invented text, which the import would stop as a file that is already there.
  const out = printed(library, "src/cli.ts", "import", input, "--shelf", shelf, "--slug", slug, "--allow-duplicate");
  const id = /^job (\S+)$/m.exec(out)?.[1];
  assert.ok(id && out.includes(`job ${id} waits for review.`), out);
  return id;
}

// A command that runs beside the test. A test that ends early stops it.
export function startCli(t: TestContext, library: string, args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: envOf(library, env),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
  const done = once(child, "close").then(([status]) => ({ status: status as number | null, stdout, stderr }));
  t.after(async () => {
    child.kill();
    await done;
  });
  return { child, done };
}
