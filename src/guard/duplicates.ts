// Whether the library already holds a dropped source: the same file, or the same words in another format.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireWriterLock, indexExists, openDatabase, WriterLockTaken, type Db } from "../db.ts";
import { DATA_MARKDOWN } from "../paths.ts";

// The hash is over the words only. An EPUB and a Word file of one book differ in their marks, their line
// wraps and their link addresses, and not in their words.
export function normalizedTextSha256(markdown: string): string {
  const words = markdown
    // The same limit as in the cleaning: a comment ends within 2,000 characters of its start.
    .replace(/<!--[\s\S]{0,2000}?-->/g, "")
    // An image is no word of the text: a converter drops it, and the cleaning drops a remote one.
    .replace(/!\[[^\[\]]*\]\((?:[^()]|\([^()]*\))*\)/g, "")
    .replace(/\]\((?:[^()]|\([^()]*\))*\)/g, "]")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
  return createHash("sha256").update(words, "utf8").digest("hex");
}

export type KnownSource = { slug: string; originSha256: string | null; textSha256: string | null };
export type Duplicate = { slug: string; by: "file" | "text" };

export function findDuplicates(known: KnownSource[], candidate: { fileSha256?: string; textSha256?: string }): Duplicate[] {
  return known.flatMap(({ slug, originSha256, textSha256 }): Duplicate[] => {
    if (candidate.fileSha256 && originSha256 === candidate.fileSha256) return [{ slug, by: "file" }];
    if (candidate.textSha256 && textSha256 === candidate.textSha256) return [{ slug, by: "text" }];
    return [];
  });
}

type Computed = { slug: string; textSha256: string };

// Writes nothing, so a dry run can call it. A source from before these hashes gets one from its Markdown.
export function readKnownSources(
  db: Db,
  markdownDir: string,
): { sources: KnownSource[]; computed: Computed[]; missing: string[] } {
  const rows = db.prepare("select slug, origin_sha256, text_sha256 from sources order by slug").all() as {
    slug: string;
    origin_sha256: string | null;
    text_sha256: string | null;
  }[];
  const computed: Computed[] = [];
  const missing: string[] = [];
  const sources = rows.map((row): KnownSource => {
    let textSha256 = row.text_sha256;
    if (textSha256 === null) {
      const file = join(markdownDir, `${row.slug}.md`);
      if (existsSync(file)) {
        textSha256 = normalizedTextSha256(readFileSync(file, "utf8"));
        computed.push({ slug: row.slug, textSha256 });
      } else missing.push(row.slug);
    }
    return { slug: row.slug, originSha256: row.origin_sha256, textSha256 };
  });
  return { sources, computed, missing };
}

// The sources from before the text hashes get theirs on the next import. An import must not wait for this, so
// the writer lock is tried once, and a later import does the work when another command holds it.
export function fillTextHashes(log: (line: string) => void): void {
  if (!indexExists()) return;
  let lock: { release(): void };
  try {
    lock = acquireWriterLock();
  } catch (error) {
    if (error instanceof WriterLockTaken) return;
    throw error;
  }
  try {
    const db = openDatabase();
    try {
      const { computed, missing } = readKnownSources(db, DATA_MARKDOWN);
      const filled = storeTextHashes(db, computed);
      if (filled) log(`text hashes: filled ${filled} older sources`);
      if (missing.length) log(`text hashes: no Markdown file for ${missing.join(", ")}`);
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
}

// The caller holds the writer lock. No search result changes, so the change id stays.
export function storeTextHashes(db: Db, computed: Computed[]): number {
  const update = db.prepare("update sources set text_sha256 = ? where slug = ? and text_sha256 is null");
  db.exec("begin immediate");
  try {
    let changed = 0;
    for (const { slug, textSha256 } of computed) changed += Number(update.run(textSha256, slug).changes);
    db.exec("commit");
    return changed;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}
