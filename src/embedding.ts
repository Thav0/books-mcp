import type { FeatureExtractionPipeline } from "@huggingface/transformers";
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { FIXTURE_MARKER, isFixtureLibrary, LIBRARY } from "./paths.ts";

export const MODEL = "nomic-ai/nomic-embed-text-v1.5";
export const DIMENSIONS = 768;

// Where the model runs. Another device can give other vectors, so whatever keeps a vector records it.
export const EMBED_DEVICE = "cpu";

const LIBRARY_PACKAGE = "@huggingface/transformers";
const DTYPE = "q8";
const DOC_PREFIX = "search_document: ";
const QUERY_PREFIX = "search_query: ";

// What an index has to record about its vectors, so it never gets a query vector from another model.
export type EmbedProfile = { model: string; dtype: string; dims: number; docPrefix: string; queryPrefix: string };

export type DownloadProgress = { file: string; loaded: number; total: number };

export type Embedder = {
  readonly name: string;
  readonly profile: EmbedProfile;
  readonly packageVersion: string; // of the embedding package, because a new one may give other vectors
  // Loads what embedding needs, so a download happens before the first text and can be shown.
  prepare(onProgress?: (p: DownloadProgress) => void): Promise<void>;
  embedDocuments(texts: string[]): Promise<Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
};

let extractor: FeatureExtractionPipeline | null = null;

// The model library is imported here and not at the top, so a process that uses the fake never loads it.
async function load(onProgress?: (p: DownloadProgress) => void): Promise<FeatureExtractionPipeline> {
  if (!extractor) {
    const { pipeline } = await import("@huggingface/transformers");
    extractor = await pipeline("feature-extraction", MODEL, {
      dtype: DTYPE,
      progress_callback: (event) => {
        if (event.status === "progress") onProgress?.({ file: event.file, loaded: event.loaded, total: event.total });
      },
    });
  }
  return extractor;
}

async function prepare(onProgress?: (p: DownloadProgress) => void): Promise<void> {
  const { ModelRegistry } = await import("@huggingface/transformers");
  const onMachine = () => ModelRegistry.is_pipeline_cached("feature-extraction", MODEL, { dtype: DTYPE });
  // The library also reports progress while it reads its cache, and that is not a download.
  const cached = await onMachine();
  try {
    await load(cached ? undefined : onProgress);
  } catch (error) {
    // When the files are on the machine, the download is not what went wrong.
    if (await onMachine()) throw error;
    throw new Error(
      "the embedding model is not on this machine and the download failed: connect to the network and run the import again",
      { cause: error },
    );
  }
}

async function embed(texts: string[]): Promise<Float32Array[]> {
  const model = await load();
  const output = await model(texts, { pooling: "mean", normalize: true });
  const data = output.data as Float32Array;
  return texts.map((_, i) => data.slice(i * DIMENSIONS, (i + 1) * DIMENSIONS));
}

const real: Embedder = {
  name: MODEL,
  profile: { model: MODEL, dtype: DTYPE, dims: DIMENSIONS, docPrefix: DOC_PREFIX, queryPrefix: QUERY_PREFIX },
  // Read from the package file that Node resolves, so the model library does not have to be loaded.
  get packageVersion() {
    return JSON.parse(readFileSync(findPackageJSON(LIBRARY_PACKAGE, import.meta.url)!, "utf8")).version as string;
  },
  prepare,
  embedDocuments: (texts) => embed(texts.map((text) => `${DOC_PREFIX}${text}`)),
  async embedQuery(text) {
    const [vector] = await embed([`${QUERY_PREFIX}${text}`]);
    return vector!;
  },
};

// A hashed bag of words (FNV-1a, 32 bit): texts that share words point the same way, which is enough to
// test ranking. Integer math and one square root give the same bytes on every machine.
function fakeVector(text: string): Float32Array {
  const vector = new Float32Array(DIMENSIONS);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let hash = 0x811c9dc5;
    for (const byte of Buffer.from(word, "utf8")) hash = Math.imul(hash ^ byte, 0x01000193);
    hash >>>= 0;
    // The top bit picks the sign, so it does not repeat what the bucket already says.
    vector[hash % DIMENSIONS]! += hash >>> 31 ? -1 : 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  // Cosine distance has no answer for a zero vector (no word, or words that cancel out).
  if (norm === 0) vector[0] = 1;
  return norm === 0 ? vector : vector.map((v) => v / norm);
}

// This is what stops fake vectors from ever reaching a real index.
function assertFixtureLibrary(): void {
  if (!isFixtureLibrary()) {
    throw new Error(`the fake embedder only runs in a library with the ${FIXTURE_MARKER} marker, not in ${LIBRARY}`);
  }
}

const fake: Embedder = {
  name: "fake",
  profile: { model: "fake-hash", dtype: "none", dims: DIMENSIONS, docPrefix: "", queryPrefix: "" },
  packageVersion: "fake-1",
  async prepare() {},
  async embedDocuments(texts) {
    assertFixtureLibrary();
    // A test of progress, cancel or kill needs embedding to take time.
    const delay = Number(process.env.BOOKS_MCP_FAKE_EMBED_MS || 0);
    if (delay) await sleep(delay * texts.length);
    return texts.map(fakeVector);
  },
  async embedQuery(text) {
    assertFixtureLibrary();
    return fakeVector(text);
  },
};

export function getEmbedder(): Embedder {
  // An empty value counts as not set, as for the library folder.
  const choice = process.env.BOOKS_MCP_EMBEDDER || "real";
  if (choice === "real") return real;
  if (choice === "fake") return fake;
  throw new Error(`BOOKS_MCP_EMBEDDER must be "real" or "fake", not "${choice}"`);
}

export async function embedDocuments(texts: string[]): Promise<Float32Array[]> {
  return getEmbedder().embedDocuments(texts);
}

export async function embedQuery(text: string): Promise<Float32Array> {
  return getEmbedder().embedQuery(text);
}

if (process.argv[1] === import.meta.filename) {
  const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, v, i) => sum + v * b[i]!, 0);
  const t0 = performance.now();
  const [related, unrelated] = await embedDocuments([
    "how much time the team is willing to spend on a feature",
    "a recipe for pancakes with blueberries",
  ]);
  const question = await embedQuery("what is appetite");
  console.log(`dims ${question.length}, ${(performance.now() - t0).toFixed(0)} ms including model load`);
  console.log(`similarity to the related text:   ${dot(question, related!).toFixed(3)}`);
  console.log(`similarity to the unrelated text: ${dot(question, unrelated!).toFixed(3)}`);
}
