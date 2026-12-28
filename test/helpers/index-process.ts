// A second process for the database tests. It talks in lines: commands come on stdin, JSON goes to stdout.
//   lock <file>   takes the writer lock and keeps it until it is killed or stdin closes
//   read <file>   keeps one read-only connection, and counts the rows of the index for every line it reads.
//                 "begin" and "commit" open and close a read transaction before the count.
import { createInterface } from "node:readline";
import { acquireWriterLock, openIndex } from "../../src/db.ts";

const [mode, file] = process.argv.slice(2) as [string, string];
const say = (line: object) => console.log(JSON.stringify(line));
// Kept for as long as this process lives: a lock that nothing refers to is let go by the next garbage
// collection, which closes its database.
let held: { release(): void } | undefined;
process.on("exit", () => void held);

if (mode === "lock") {
  held = acquireWriterLock(file);
  say({ ready: true });
  process.stdin.resume();
} else {
  const db = openIndex(file, { readOnly: true });
  const count = (table: string) => (db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;
  say({ ready: true });
  for await (const command of createInterface({ input: process.stdin })) {
    try {
      if (command === "begin" || command === "commit") db.exec(command);
      say({ chunks: count("chunks"), vectors: count("chunks_vec"), texts: count("chunks_fts") });
    } catch (error) {
      say({ error: (error as Error).message });
    }
  }
  db.close();
}
