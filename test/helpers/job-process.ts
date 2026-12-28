// A second process for the tests of the job store. It prints one JSON line for each step.
//   claim <job>   waits for a line on stdin, then tries to claim the job
//   lock          takes the runner lock and keeps it until it is killed or stdin closes
import { once } from "node:events";
import { writeSync } from "node:fs";
import { openAppDatabase } from "../../src/db.ts";
import { acquireRunnerLock, claimJob } from "../../src/pipeline/jobs.ts";

const [mode, jobId = ""] = process.argv.slice(2);
// Written at once, so a line that was printed before a kill is never lost.
const say = (line: object) => writeSync(1, `${JSON.stringify(line)}\n`);

if (mode === "lock") {
  acquireRunnerLock();
  say({ ready: true });
  process.stdin.resume();
} else {
  const db = openAppDatabase();
  say({ ready: true });
  await once(process.stdin, "data");
  say({ claimed: claimJob(db, jobId) });
  db.close();
}
