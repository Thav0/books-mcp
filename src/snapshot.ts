import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readCatalog } from "./catalog.ts";
import { openDatabase } from "./db.ts";
import { DATA_SNAPSHOTS } from "./paths.ts";
import { readGolden, readGuardQueries } from "./quality/golden.ts";
import { diffSnapshots, formatDiff, guardedQueries, takeSnapshot, type SnapshotItem } from "./quality/snapshot.ts";

// Ranking snapshot. Before a change to the library (a new book, a chunker tweak, a model swap) save the
// ranked ids for a fixed set of queries, save again after, then diff. Only the guarded shelves of the
// catalog are searched, and the diff matches queries by shelf and text, so golden questions added between
// the two saves are left out. Ids and scores only, never book text.
//   node src/snapshot.ts save before
//   node src/snapshot.ts diff before after

async function save(name: string): Promise<void> {
  const db = openDatabase({ readOnly: true });
  const catalog = readCatalog(db);
  const items = await takeSnapshot(db, catalog, guardedQueries(catalog, readGolden(), readGuardQueries()));
  await mkdir(DATA_SNAPSHOTS, { recursive: true });
  await writeFile(resolve(DATA_SNAPSHOTS, `${name}.json`), JSON.stringify(items));
  console.log(`saved ${items.length} queries to data/snapshots/${name}.json`);
}

async function diff(beforeName: string, afterName: string): Promise<void> {
  const load = async (n: string) =>
    JSON.parse(await readFile(resolve(DATA_SNAPSHOTS, `${n}.json`), "utf8")) as SnapshotItem[];
  const names = { before: beforeName, after: afterName };
  const found = diffSnapshots(await load(beforeName), await load(afterName), names);
  for (const line of formatDiff(found, names)) console.log(line);
}

if (process.argv[1] === import.meta.filename) {
  const [command, a, b] = process.argv.slice(2);
  if (command === "save" && a) await save(a);
  else if (command === "diff" && a && b) await diff(a, b);
  else throw new Error("usage: node src/snapshot.ts save <name> | diff <before> <after>");
}
