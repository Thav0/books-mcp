// Query vectors are kept in the app database, so a second run over the same questions embeds nothing.
// A vector is only used again for the same text that is embedded in the same way.
import { createHash } from "node:crypto";
import type { Db } from "../db.ts";
import { EMBED_DEVICE, getEmbedder, type Embedder } from "../embedding.ts";
import type { QueryEmbedder } from "../search.ts";

export type QueryCache = { embed: QueryEmbedder; hits(): number; misses(): number };

export function cachedQueryEmbedder(appDb: Db, embedder: Embedder = getEmbedder()): QueryCache {
  const { model, dtype, dims, queryPrefix } = embedder.profile;
  const profile = [model, dtype, dims, queryPrefix, EMBED_DEVICE, embedder.packageVersion];
  const keyOf = (query: string) => createHash("sha256").update(JSON.stringify([...profile, query])).digest("hex");
  let hits = 0;
  let misses = 0;

  // The cache only saves work, so a file that cannot be read or written never fails a search.
  function read(key: string): Float32Array | null {
    try {
      const row = appDb.prepare("select vector from query_vectors where key = ?").get(key) as
        | { vector: Uint8Array }
        | undefined;
      // A row of another size is broken, and it is written again.
      if (row?.vector.byteLength !== dims * Float32Array.BYTES_PER_ELEMENT) return null;
      // A copy, because the bytes of a row need not start where a float may start.
      return new Float32Array(new Uint8Array(row.vector).buffer);
    } catch {
      return null;
    }
  }

  function write(key: string, vector: Float32Array): void {
    try {
      appDb
        .prepare("insert or replace into query_vectors (key, vector, created_at) values (?, ?, ?)")
        .run(key, vector, new Date().toISOString());
    } catch {
      // The file is locked or the disk is full. The vector is used and not kept.
    }
  }

  return {
    async embed(query) {
      const key = keyOf(query);
      const cached = read(key);
      if (cached) {
        hits++;
        return cached;
      }
      const vector = await embedder.embedQuery(query);
      misses++;
      write(key, vector);
      return vector;
    },
    hits: () => hits,
    misses: () => misses,
  };
}
