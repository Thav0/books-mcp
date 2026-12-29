// Puts the files of one job folder into an index: the rows of one source, in one short transaction. The
// guard copy and the live index are both loaded here, so what was measured is what goes live.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addShelf, addSource } from "../catalog.ts";
import { readMeta, touchChangeId, type Db } from "../db.ts";
import { DIMENSIONS } from "../embedding.ts";
import { failpoint } from "../failpoint.ts";
import type { Chunk } from "../ingest/chunk.ts";
import { readVectorProfile, type VectorProfile } from "./embed.ts";
import type { SourceFile } from "./types.ts";

const VECTOR_BYTES = DIMENSIONS * 4;

export class VectorProfileMismatch extends Error {}

const readJson = <T>(file: string) => JSON.parse(readFileSync(file, "utf8")) as T;

// Such vectors would load without an error and then never be found.
function assertProfileOfIndex(db: Db, profile: VectorProfile): void {
  const meta = readMeta(db);
  const other = [
    ["model", meta.embed_model, profile.model],
    ["dtype", meta.embed_dtype, profile.dtype],
    ["size", meta.embed_dims, String(profile.dims)],
    ["document prefix", meta.embed_doc_prefix, profile.docPrefix],
    ["query prefix", meta.embed_query_prefix, profile.queryPrefix],
  ].filter(([, stored, used]) => stored !== used);
  if (!other.length) return;
  const list = other.map(([name, stored, used]) => `${name} "${used}" where the index has "${stored}"`);
  throw new VectorProfileMismatch(`the vectors do not fit this index: ${list.join(", ")}`);
}

// One hash over the files of a source that a load reads. The guard copy and the guard result of a job are
// about exactly these bytes, so both are made again when a resume or a hand has changed one of the files.
export function sourceFilesSha256(slug: string, dir: string): string {
  const hash = createHash("sha256");
  for (const extension of ["jsonl", "ids", "f32", "profile.json"]) {
    const file = join(dir, `${slug}.${extension}`);
    hash.update(`${extension}\n`);
    if (existsSync(file)) hash.update(readFileSync(file));
  }
  return hash.digest("hex");
}

// The chunks and their vectors, checked against each other, so that a half made folder is never loaded.
function readChunksAndVectors(db: Db, slug: string, dir: string) {
  const profile = readVectorProfile(dir, slug);
  if (!profile) throw new Error(`there is no vector profile for "${slug}" in ${dir}`);
  const data = readFileSync(join(dir, `${slug}.jsonl`));
  if (profile.chunksSha256 !== createHash("sha256").update(data).digest("hex")) {
    throw new Error(`the chunks of "${slug}" changed after they were embedded`);
  }
  const chunks = data
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Chunk);
  if (profile.done !== profile.total || profile.total !== chunks.length) {
    throw new Error(`"${slug}" has ${chunks.length} chunks, and ${profile.done} of ${profile.total} are embedded`);
  }
  if (readFileSync(join(dir, `${slug}.ids`), "utf8") !== chunks.map((chunk) => `${chunk.id}\n`).join("")) {
    throw new Error(`the id file of "${slug}" does not hold the ids of its chunks in their order`);
  }
  const vectors = readFileSync(join(dir, `${slug}.f32`));
  if (vectors.length !== chunks.length * VECTOR_BYTES) {
    throw new Error(`the vector file of "${slug}" does not hold one vector for each of its ${chunks.length} chunks`);
  }
  assertProfileOfIndex(db, profile);
  return { chunks, vectors };
}

function replaceRows(db: Db, slug: string, chunks: Chunk[], vectors: Buffer): void {
  // One statement for each table: the text table has no index on the id, so a delete for each chunk would
  // read the whole table each time. The rows of `chunks` go last, because the other two find their ids there.
  const old = "where id in (select id from chunks where book = ?)";
  db.prepare(`delete from chunks_vec ${old}`).run(slug);
  db.prepare(`delete from chunks_fts ${old}`).run(slug);
  db.prepare("delete from chunks where book = ?").run(slug);

  const insertChunk = db.prepare(
    "insert into chunks (id, book, headings, text, timestamp, tokens) values (?, ?, ?, ?, ?, ?)",
  );
  const insertVec = db.prepare("insert into chunks_vec (id, embedding) values (?, ?)");
  const insertFts = db.prepare("insert into chunks_fts (id, headings, text) values (?, ?, ?)");
  chunks.forEach((c, i) => {
    insertChunk.run(c.id, c.book, JSON.stringify(c.headings), c.text, c.timestamp, c.tokens);
    insertVec.run(c.id, vectors.subarray(i * VECTOR_BYTES, (i + 1) * VECTOR_BYTES));
    insertFts.run(c.id, c.headings.join(" > "), c.text);
  });
}

// The shelf and the source row. A source of the old scripts has no job, and its row stays as it is.
function writeCatalogRows(db: Db, slug: string, dir: string, file: SourceFile): void {
  const { shelf, source, jobId } = file;
  const known = db.prepare("select shelf_id from sources where slug = ?").get(slug) as { shelf_id: string } | undefined;
  // Asked here and not only when the job is made: a job can wait for days, and the library moves on.
  if (jobId !== null && known && known.shelf_id !== source.shelfId) {
    throw new Error(
      `"${slug}" is on the shelf "${known.shelf_id}" in the library, and this job would move it to "${source.shelfId}". Throw the job away, then import with --shelf ${known.shelf_id} or with another --slug.`,
    );
  }
  if (shelf && !db.prepare("select 1 from shelves where id = ?").get(shelf.id)) addShelf(db, shelf);
  const at = new Date().toISOString();
  if (jobId === null) {
    const { changes } = db.prepare("update sources set updated_at = ? where slug = ?").run(at, slug);
    if (!Number(changes)) throw new Error(`there is no source "${slug}" in the index`);
    return;
  }
  if (!known) addSource(db, source);
  const converted = join(dir, "convert.json");
  const made = existsSync(converted)
    ? readJson<{ converter: string; converterVersion: string | null; textSha256?: string }>(converted)
    : null;
  db.prepare(
    `update sources set shelf_id = ?, title = ?, short_title = ?, kind = ?, local_only = ?, licence_note = ?,
       origin_name = ?, origin_sha256 = ?, job_id = ?, converter = ?, converter_version = ?, settings_json = ?,
       text_sha256 = ?, updated_at = ?
     where slug = ?`,
  ).run(
    source.shelfId,
    source.title,
    source.shortTitle,
    source.kind,
    Number(source.localOnly),
    source.licenceNote,
    file.originName,
    file.originSha256,
    jobId,
    made?.converter ?? null,
    made?.converterVersion ?? null,
    JSON.stringify(file.settings),
    made?.textSha256 ?? null,
    at,
    slug,
  );
}

// The caller writes catalog.json for the live index. A guard copy needs none.
export function loadSource(db: Db, slug: string, dir: string): { chunks: number; changeId: string; ms: number } {
  const { chunks, vectors } = readChunksAndVectors(db, slug, dir);
  const file = readJson<SourceFile>(join(dir, "source.json"));
  const startedAt = performance.now();
  db.exec("begin immediate");
  let changeId: string;
  try {
    replaceRows(db, slug, chunks, vectors);
    writeCatalogRows(db, slug, dir, file);
    changeId = touchChangeId(db);
    failpoint("load:in-transaction");
    db.exec("commit");
  } catch (error) {
    // SQLite ends the transaction by itself after some errors, and a second rollback would hide them.
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
  return { chunks: chunks.length, changeId, ms: performance.now() - startedAt };
}
