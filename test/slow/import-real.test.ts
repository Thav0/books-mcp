// An import with the real embedding model, which the fake one cannot stand in for: the worker has to be
// heard from while the model works. It is not part of `pnpm test`, because it needs the model (it is
// downloaded on the first run) and takes a while. Run it with: pnpm test:slow
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { WorkerLine } from "../../src/pipeline/start.ts";
import { makeTempLibrary } from "../fixtures/library.ts";

const library = await makeTempLibrary();
// The marker is all that this library needs. It has no index, so no fixture vector meets a real one.
writeFileSync(join(library.dir, ".fixture-library"), "");
process.env.BOOKS_MCP_HOME = library.dir;
// The worker takes its environment from this process.
process.env.BOOKS_MCP_EMBEDDER = "real";
const { openAppDatabase } = await import("../../src/db.ts");
const { DIMENSIONS } = await import("../../src/embedding.ts");
const { acquireRunnerLock, createJob, getJob, jobDir } = await import("../../src/pipeline/jobs.ts");
const { startWorker } = await import("../../src/pipeline/start.ts");

const db = openAppDatabase();
after(async () => {
  db.close();
  await library.remove();
});

const WORDS = (
  "lantern wick foghorn headland hawser bollard splice sandbar buoy ochre scraper pennant halyard turnstile " +
  "gangway twine cork sawdust slab winch pulley grease sluice furrow quince scion raffia brazier blossom comb " +
  "nectar crate slat pallet pomace cask yeast ladder spur loam auger straw burlap"
).split(" ");

// The same text on every run: one chunk for each section, of 90 to 350 words.
const inventedMarkdown = (count: number) =>
  `# Harbour Log\n\n${Array.from({ length: count }, (_, i) => {
    const words = Array.from({ length: 90 + ((i * 97) % 261) }, (_, j) => WORDS[(i * 31 + j * 7 + (j >> 3)) % WORDS.length]);
    return `## Watch ${i + 1}\n\n${words.join(" ")}.`;
  }).join("\n\n")}\n`;

test("an import with the real model ends in review and is heard from at least every 1.5 seconds", async (t) => {
  const input = join(library.dir, "harbour-real.md");
  writeFileSync(input, inventedMarkdown(200));
  const job = createJob(db, {
    source: {
      slug: "harbour-real",
      shelfId: "harbour",
      title: "Harbour Log",
      shortTitle: "Harbour",
      kind: "notes",
      localOnly: true,
      licenceNote: null,
    },
    shelf: {
      id: "harbour",
      toolName: "search_harbour_knowledge",
      title: "harbour",
      description: "Search the invented harbour notes.",
      guarded: false,
    },
    originName: "harbour-real.md",
    inputPath: input,
  });

  const lines: { at: number; line: WorkerLine }[] = [];
  const worker = startWorker(job.id, (line) => lines.push({ at: performance.now(), line }));
  let ended = false;
  void worker.done.then(() => (ended = true));
  t.after(() => {
    if (!ended) process.kill(worker.pid);
  });
  const said = () => JSON.stringify(lines.slice(-4).map(({ line }) => line));
  assert.deepEqual(await worker.done, { code: 0, signal: null }, said());
  assert.equal(getJob(db, job.id)!.state, "review", said());

  const embed = lines.filter(({ line }) => "stage" in line && line.stage === "embed");
  const longest = Math.max(...embed.slice(1).map(({ at }, i) => at - embed[i]!.at));
  const chunks = readFileSync(join(jobDir(job.id), "harbour-real.jsonl"), "utf8").split("\n").filter(Boolean).length;
  const counted = embed.flatMap(({ at, line }) =>
    line.type === "progress" && line.unit === "chunks" ? [{ at, done: line.done }] : [],
  );
  const [first, last] = [counted[0]!, counted.at(-1)!];
  const rate = (last.done - first.done) / ((last.at - first.at) / 1000);
  t.diagnostic(`${chunks} chunks, ${rate.toFixed(1)} chunks a second, longest gap ${Math.round(longest)} ms`);

  assert.ok(longest <= 1500, `a gap of ${Math.round(longest)} ms between two lines of the embed stage`);
  assert.equal(chunks, 200);
  assert.equal(statSync(join(jobDir(job.id), "harbour-real.f32")).size, chunks * DIMENSIONS * 4);
  // Signal 0 only asks whether the process is still there.
  assert.throws(() => process.kill(worker.pid, 0), { code: "ESRCH" });
  acquireRunnerLock().release();
});
