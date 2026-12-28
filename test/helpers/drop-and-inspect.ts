// What the tests of the import checks share: a file as a person drops it, the job table of a library, and
// the rows that one source has in the three tables of an index.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openAppDatabase, type Db } from "../../src/db.ts";
import { inspect } from "./library-commands.ts";

export function dropFile(library: string, name: string, markdown: string): string {
  const folder = join(library, "dropped");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  writeFileSync(file, markdown);
  return file;
}

export function withJobs<T>(library: string, use: (db: Db) => T): T {
  const db = openAppDatabase(join(library, "db", "app.sqlite"));
  try {
    return use(db);
  } finally {
    db.close();
  }
}

// The rows of one source in the three tables, with its vectors as bytes.
export const rowsOf = (index: string, slug: string) =>
  inspect(index, (db) => {
    const ofSlug = "id in (select id from chunks where book = ?)";
    return {
      chunks: db.prepare("select * from chunks where book = ? order by id").all(slug),
      vectors: db.prepare(`select id, embedding from chunks_vec where ${ofSlug} order by id`).all(slug),
      texts: db.prepare(`select * from chunks_fts where ${ofSlug} order by id`).all(slug),
    };
  });
