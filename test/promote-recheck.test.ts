// A golden question that arrives while a promote runs: the promote looks at the question files once more
// before it loads, and measures again. The promote runs in this process, because the test has to step in
// between two of its lines. All text is invented.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const template = await makeTempLibrary();
await buildFixtureLibrary(template.dir);
const home = await makeTempLibrary();
process.env.BOOKS_MCP_HOME = home.dir;
const { cli, indexOf, stateOf } = await import("./helpers/library-commands.ts");
const { openAppDatabase } = await import("../src/db.ts");
const { getEmbedder } = await import("../src/embedding.ts");
const { promoteJob } = await import("../src/pipeline/promote.ts");

const PATIENT = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };
beforeEach(() => {
  rmSync(home.dir, PATIENT);
  cpSync(template.dir, home.dir, { recursive: true });
});
after(async () => {
  await home.remove();
  await template.remove();
});

const LOST = "hawser splice bollard";
// Eight short sections that are all about one golden question of the fixture, so the passage that the
// question expects leaves the top 5.
const CROWD = `# Rope Diary\n\n${Array.from(
  { length: 8 },
  (_, i) => `## Splice ${i + 1}\n\nhawser splice bollard, hawser splice bollard, entry ${i + 1}.`,
).join("\n\n")}\n`;

const questionsFile = () => join(home.dir, "eval", "questions.jsonl");
const queriesFile = () => join(home.dir, "eval", "guard-queries.jsonl");
const linesOf = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);

// The job waits in review with warnings only, because the question that its text takes is not in the file yet.
function crowdInReview(): string {
  writeFileSync(questionsFile(), `${linesOf(questionsFile()).filter((line) => !line.includes(LOST)).join("\n")}\n`);
  const folder = join(home.dir, "dropped");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "rope-diary.md");
  writeFileSync(file, CROWD);
  const result = cli(home.dir, "import", file, "--shelf", "product");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^guard: 0 blocks, /m);
  return /^job (\S+)$/m.exec(result.stdout)![1]!;
}

function addTheQuestion(): void {
  const result = cli(home.dir, "questions", "add", LOST, "--book", "shape-up");
  assert.equal(result.status, 0, result.stderr);
}

async function promote(id: string, onLine: (line: string) => void = () => {}) {
  const db = openAppDatabase();
  const log: string[] = [];
  try {
    await promoteJob(
      db,
      id,
      (line) => {
        log.push(line);
        onLine(line);
      },
      { accept: "the warnings are fine" },
    );
    return { log, error: "" };
  } catch (error) {
    return { log, error: (error as Error).message };
  } finally {
    db.close();
  }
}

const STOPPED = /^the guard found 1 block and \d+ warnings? that are not accepted, so nothing was promoted\. /;

test("a golden question that arrives after the backup of a promote is measured before the load", async () => {
  const id = crowdInReview();
  const old = stateOf(indexOf(home.dir));
  let added = false;

  const { log, error } = await promote(id, (line) => {
    if (!line.startsWith("backup") || added) return;
    added = true;
    addTheQuestion();
  });

  assert.equal(added, true);
  assert.match(error, STOPPED);
  assert.ok(log.some((line) => line.startsWith("guard run again: ")), log.join("\n"));
  assert.ok(log.some((line) => line.startsWith(`  block golden-lost [product] "${LOST}": `)), log.join("\n"));
  assert.deepEqual(stateOf(indexOf(home.dir)), old);
});

test("a golden question that arrives while the promote measures is measured too", async () => {
  const id = crowdInReview();
  const old = stateOf(indexOf(home.dir));
  // Another order of the guard queries gives another hash, so this promote measures again, and an empty
  // cache makes that run ask the embedder, which is where the test steps in.
  writeFileSync(queriesFile(), `${linesOf(queriesFile()).reverse().join("\n")}\n`);
  const db = openAppDatabase();
  db.exec("delete from query_vectors");
  db.close();
  const embedder = getEmbedder();
  const original = embedder.embedQuery;
  let added = false;
  embedder.embedQuery = (text) => {
    if (!added) {
      added = true;
      addTheQuestion();
    }
    return original(text);
  };

  let run: Awaited<ReturnType<typeof promote>>;
  try {
    run = await promote(id);
  } finally {
    embedder.embedQuery = original;
  }

  assert.equal(added, true);
  assert.match(run.error, STOPPED);
  // Once for the other order of the queries, and once more for the question that came in under it.
  assert.equal(run.log.filter((line) => line.startsWith("guard run again: ")).length, 2, run.log.join("\n"));
  assert.deepEqual(stateOf(indexOf(home.dir)), old);
});
