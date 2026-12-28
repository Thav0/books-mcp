// The fourth stage: one vector for each chunk, appended to files in the job folder, so a kill costs one
// chunk and the live index is not touched.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, readFile, rm, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { indexExists, openDatabase, readMeta } from "../db.ts";
import { DIMENSIONS, getEmbedder, type EmbedProfile } from "../embedding.ts";
import { failpoint } from "../failpoint.ts";
import type { Chunk } from "../ingest/chunk.ts";
import { assertSameProfile } from "../search.ts";
import { writeFileAtomic } from "./files.ts";
import type { Stage, StageContext } from "./types.ts";

const VECTOR_BYTES = DIMENSIONS * 4;
const SAVE_MS = 250;

export type VectorProfile = EmbedProfile & {
  // "16" for the old embed script, which embeds that many chunks in one call. "mixed" for an experiment
  // that kept the vectors of the chunks it did not change and made the others one chunk a call.
  batch: "one" | "16" | "mixed";
  device: "cpu";
  packageVersion: string;
  chunksSha256: string; // of <slug>.jsonl
  total: number;
  done: number;
};

const filesOf = (dir: string, slug: string) => ({
  vectors: join(dir, `${slug}.f32`),
  ids: join(dir, `${slug}.ids`),
  profile: join(dir, `${slug}.profile.json`),
});

export function readVectorProfile(dir: string, slug: string): VectorProfile | null {
  const { profile } = filesOf(dir, slug);
  return existsSync(profile) ? (JSON.parse(readFileSync(profile, "utf8")) as VectorProfile) : null;
}

// A vector from another model finds nothing and raises no error, so the live index is asked first.
function checkLiveIndex({ docPrefix }: EmbedProfile): void {
  if (!indexExists()) return;
  // Not read-only: such a connection leaves the two WAL files beside the index, and an import leaves the
  // folder of the index as it found it until the owner promotes.
  const db = openDatabase();
  try {
    assertSameProfile(db);
    // A search never reads the document prefix, and a new vector depends on it.
    const stored = readMeta(db).embed_doc_prefix;
    if (stored !== undefined && stored !== docPrefix) {
      throw new Error(`the index was embedded with the document prefix "${stored}", and this process uses "${docPrefix}"`);
    }
  } finally {
    db.close();
  }
}

// What this run has to do, and what it records about its vectors apart from how far it is.
async function planOf(ctx: StageContext) {
  const embedder = getEmbedder();
  checkLiveIndex(embedder.profile);
  const data = await readFile(join(ctx.dir, `${ctx.slug}.jsonl`));
  const lines = data.toString("utf8").split("\n").filter(Boolean);
  const chunks = lines.map((line) => JSON.parse(line) as Chunk);
  const wanted: Omit<VectorProfile, "done"> = {
    ...embedder.profile,
    batch: "one",
    device: "cpu",
    packageVersion: embedder.packageVersion,
    chunksSha256: createHash("sha256").update(data).digest("hex"),
    total: chunks.length,
  };
  return { embedder, chunks, wanted };
}

const sameRun = (stored: VectorProfile, wanted: Omit<VectorProfile, "done">) =>
  Object.entries(wanted).every(([key, value]) => stored[key as keyof VectorProfile] === value);

const sizeOf = async (file: string) => (existsSync(file) ? (await stat(file)).size : 0);

// Only lines with their line end: a kill can leave half of the last one.
const wholeLines = async (file: string) => (existsSync(file) ? (await readFile(file, "utf8")).split("\n").slice(0, -1) : []);

// How many chunks an earlier run left for this one, with both files cut back to exactly that many.
async function keptChunks(ctx: StageContext, wanted: Omit<VectorProfile, "done">): Promise<number> {
  const files = filesOf(ctx.dir, ctx.slug);
  const stored = readVectorProfile(ctx.dir, ctx.slug);
  let kept = 0;
  if (stored && sameRun(stored, wanted)) {
    const ids = await wholeLines(files.ids);
    kept = Math.min(stored.done, Math.floor((await sizeOf(files.vectors)) / VECTOR_BYTES), ids.length);
    if (kept) {
      await truncate(files.vectors, kept * VECTOR_BYTES);
      await truncate(files.ids, Buffer.byteLength(ids.slice(0, kept).map((id) => `${id}\n`).join("")));
    }
  }
  if (!kept) {
    // The profile goes first: without it no later run can take the old vectors for its own.
    for (const file of [files.profile, files.vectors, files.ids]) await rm(file, { force: true });
  }
  return kept;
}

// The result of the work, or the reason of the signal when that comes first. The work itself goes on,
// and nobody waits for it.
function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export const embedStage: Stage = {
  name: "embed",
  outputs: (ctx) => Object.values(filesOf(ctx.dir, ctx.slug)),
  async isDone(ctx) {
    const { wanted } = await planOf(ctx);
    const files = filesOf(ctx.dir, ctx.slug);
    const stored = readVectorProfile(ctx.dir, ctx.slug);
    return (
      stored !== null &&
      sameRun(stored, wanted) &&
      stored.done === wanted.total &&
      (await sizeOf(files.vectors)) === wanted.total * VECTOR_BYTES &&
      (await wholeLines(files.ids)).length === wanted.total
    );
  },
  async run(ctx) {
    const { embedder, chunks, wanted } = await planOf(ctx);
    // A download can take minutes, and a cancel must not wait for it.
    await orStopped(
      embedder.prepare(({ file, loaded, total }) =>
        ctx.report({ stage: "embed", done: loaded, total, unit: "bytes", message: `the model is being downloaded (${file})` }),
      ),
      ctx.signal,
    );
    const files = filesOf(ctx.dir, ctx.slug);
    let done = await keptChunks(ctx, wanted);
    let savedAt = 0;
    const save = async () => {
      await writeFileAtomic(files.profile, `${JSON.stringify({ ...wanted, done }, null, 2)}\n`);
      savedAt = performance.now();
    };

    // Written before the first vector, so the files say from the start what they hold.
    await save();
    try {
      for (const chunk of chunks.slice(done)) {
        ctx.signal.throwIfAborted();
        // One chunk a call, so a vector depends on its own text only and the memory stays low.
        const [vector] = await embedder.embedDocuments([`${chunk.headings.join(" > ")}\n\n${chunk.text}`]);
        await appendFile(files.vectors, new Uint8Array(vector!.buffer, vector!.byteOffset, vector!.byteLength));
        // A test kills the process here, where the two files disagree.
        if (done === Math.floor(chunks.length / 2)) failpoint("embed:mid");
        await appendFile(files.ids, `${chunk.id}\n`);
        done++;
        ctx.report({ stage: "embed", done, total: chunks.length, unit: "chunks" });
        if (performance.now() - savedAt >= SAVE_MS) await save();
      }
    } finally {
      await save();
    }
  },
};
