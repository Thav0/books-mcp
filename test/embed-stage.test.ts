// The embed stage: what it writes, how it goes on after a kill, and when it starts again from nothing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { openAppDatabase, openDatabase } = await import("../src/db.ts");
const { createJob, getJob, jobDir } = await import("../src/pipeline/jobs.ts");
const { readVectorProfile } = await import("../src/pipeline/embed.ts");
const { runJobProcess, sections } = await import("./helpers/job-runs.ts");
const { assertKilled, cli, printed } = await import("./helpers/library-commands.ts");

const db = openAppDatabase();
after(async () => {
  db.close();
  await library.remove();
});

const CHUNKS = 20;
const VECTOR_BYTES = 768 * 4;
// Slow enough that the profile file is written a few times before the middle chunk.
const KILLED = { BOOKS_MCP_FAIL_AT: "embed:mid", BOOKS_MCP_FAKE_EMBED_MS: "60" };

// A slug of the live catalog, so the old script can embed the same text under it.
function newJob() {
  const input = join(library.dir, "dropped.md");
  writeFileSync(input, sections(CHUNKS));
  return createJob(db, {
    source: {
      slug: "shape-up",
      shelfId: "product",
      title: "Harbour Log",
      shortTitle: "Harbour",
      kind: "notes",
      localOnly: true,
      licenceNote: null,
    },
    shelf: null,
    originName: "Harbour Log.md",
    inputPath: input,
  });
}

const fileOf = (id: string, name: string) => join(jobDir(id), name);
const vectorsOf = (id: string) => readFileSync(fileOf(id, "shape-up.f32"));
const idsOf = (id: string) => readFileSync(fileOf(id, "shape-up.ids"), "utf8").split("\n").slice(0, -1);
const chunkIdsOf = (id: string) =>
  readFileSync(fileOf(id, "shape-up.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { id: string }).id);

async function cleanRun() {
  const job = newJob();
  assert.deepEqual((await runJobProcess(library.dir, job.id)).result, { state: "review" });
  return job;
}

test("a job writes one vector for each chunk, the same bytes as the old script puts into an index", async () => {
  const job = newJob();
  const run = await runJobProcess(library.dir, job.id);
  assert.deepEqual(run.result, { state: "review" }, run.stderr);

  const ids = chunkIdsOf(job.id);
  assert.equal(ids.length, CHUNKS);
  assert.deepEqual(idsOf(job.id), ids);
  const vectors = vectorsOf(job.id);
  assert.equal(vectors.length, CHUNKS * VECTOR_BYTES);
  assert.deepEqual(readVectorProfile(jobDir(job.id), "shape-up"), {
    model: "fake-hash",
    dtype: "none",
    dims: 768,
    docPrefix: "",
    queryPrefix: "",
    batch: "one",
    device: "cpu",
    packageVersion: "fake-1",
    chunksSha256: createHash("sha256").update(readFileSync(fileOf(job.id, "shape-up.jsonl"))).digest("hex"),
    total: CHUNKS,
    done: CHUNKS,
  });

  writeFileSync(join(library.dir, "markdown", "shape-up.md"), sections(CHUNKS));
  printed(library.dir, "src/ingest/chunk.ts", "shape-up");
  printed(library.dir, "src/ingest/embed.ts", "shape-up");
  const index = openDatabase({ readOnly: true });
  try {
    const select = index.prepare("select embedding from chunks_vec where id = ?");
    ids.forEach((id, i) => {
      const { embedding } = select.get(id) as { embedding: Uint8Array };
      assert.ok(Buffer.from(embedding).equals(vectors.subarray(i * VECTOR_BYTES, (i + 1) * VECTOR_BYTES)), id);
    });
  } finally {
    index.close();
  }
});

test("a job killed in the middle of embedding goes on from its last recorded chunk", async () => {
  const clean = await cleanRun();
  const job = newJob();
  assertKilled(await runJobProcess(library.dir, job.id, KILLED));
  assert.equal(getJob(db, job.id)!.state, "running");
  // The kill came between the vector and its id, so the two files disagree.
  assert.equal(vectorsOf(job.id).length / VECTOR_BYTES, CHUNKS / 2 + 1);
  assert.equal(idsOf(job.id).length, CHUNKS / 2);

  const list = cli(library.dir, "jobs");
  assert.match(list.stdout, new RegExp(`^${job.id}  shape-up  product  interrupted  embed  `, "m"), list.stderr);
  const resumed = cli(library.dir, "jobs", "resume", job.id);
  assert.equal(resumed.status, 0, resumed.stderr);
  const first = /^embed: (\d+)\/\d+ chunks/m.exec(resumed.stdout);
  assert.ok(Number(first?.[1]) > 1, resumed.stdout);
  assert.equal(getJob(db, job.id)!.state, "review");
  assert.ok(vectorsOf(job.id).equals(vectorsOf(clean.id)));
  assert.deepEqual(idsOf(job.id), idsOf(clean.id));
  assert.equal(new Set(idsOf(job.id)).size, CHUNKS);
});

test("vectors of another package version or of another chunk file are thrown away", async () => {
  const clean = await cleanRun();
  const changes: [string, (text: string) => string][] = [
    ["shape-up.profile.json", (text) => text.replace('"fake-1"', '"fake-0"')],
    // The token count is not embedded, so the new vectors are still the ones of the clean run.
    ["shape-up.jsonl", (text) => text.replace('"tokens":', '"tokens":1')],
  ];
  for (const [name, change] of changes) {
    const job = newJob();
    assertKilled(await runJobProcess(library.dir, job.id, KILLED));
    const before = readFileSync(fileOf(job.id, name), "utf8");
    assert.notEqual(change(before), before, name);
    writeFileSync(fileOf(job.id, name), change(before));

    const again = await runJobProcess(library.dir, job.id);
    assert.deepEqual(again.result, { state: "review" }, again.stderr);
    assert.equal(again.embedded[0], 1, name);
    assert.ok(vectorsOf(job.id).equals(vectorsOf(clean.id)), name);
    assert.deepEqual(idsOf(job.id), idsOf(clean.id), name);
  }
});

// Only the version is read: nothing of the real model is loaded.
test("the real embedder names the installed version of its package", async () => {
  const { getEmbedder } = await import("../src/embedding.ts");
  process.env.BOOKS_MCP_EMBEDDER = "real";
  try {
    assert.match(getEmbedder().packageVersion, /^\d+\.\d+\.\d+/);
  } finally {
    process.env.BOOKS_MCP_EMBEDDER = "fake";
  }
});

test("an index of another model or prefix stops the job before it writes a vector", async () => {
  const set = (key: string, value: string) => {
    const index = openDatabase();
    try {
      index.prepare("update meta set value = ? where key = ?").run(value, key);
    } finally {
      index.close();
    }
  };
  for (const [key, other, stored, message] of [
    ["embed_dtype", "fp32", "none", /^the index was embedded with fake-hash \(dtype fp32, /],
    ["embed_doc_prefix", "passage: ", "", /^the index was embedded with the document prefix "passage: "/],
  ] as const) {
    const job = newJob();
    set(key, other);
    try {
      const run = await runJobProcess(library.dir, job.id);
      assert.equal(run.result?.state, "failed", run.stderr);
      assert.match(run.result.error!, message);
    } finally {
      set(key, stored);
    }
    for (const name of ["shape-up.f32", "shape-up.ids", "shape-up.profile.json"]) {
      assert.equal(existsSync(fileOf(job.id, name)), false, name);
    }
  }
});
