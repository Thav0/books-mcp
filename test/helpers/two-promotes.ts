// Two calls of promoteJob in one process, started at the same moment. The library of a process is fixed by
// BOOKS_MCP_HOME, so a test runs this as its child. It prints what each call did as one line of JSON.
import { openAppDatabase } from "../../src/db.ts";
import { promoteJob } from "../../src/pipeline/promote.ts";

const db = openAppDatabase();
const calls = process.argv.slice(2).map((id) => ({ id, log: [] as string[] }));
const results = await Promise.allSettled(calls.map(({ id, log }) => promoteJob(db, id, (line) => log.push(line))));
db.close();
console.log(
  JSON.stringify(
    results.map((result, i) => ({
      error: result.status === "rejected" ? (result.reason as Error).message : null,
      log: calls[i]!.log,
    })),
  ),
);
