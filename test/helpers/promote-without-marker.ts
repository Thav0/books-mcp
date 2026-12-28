// Calls promoteJob on a library that loses its marker after this process started, which is how a library
// of real books looks to it. The fake embedder refuses such a library, so this only works for a job whose
// guard result needs no new measuring. BOOKS_MCP_HOME names the fixture library, and the one argument is
// the job id.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { openAppDatabase } from "../../src/db.ts";
import { FIXTURE_MARKER, LIBRARY } from "../../src/paths.ts";
import { promoteJob } from "../../src/pipeline/promote.ts";

const appDb = openAppDatabase(join(LIBRARY, "db", "app.sqlite"));
rmSync(join(LIBRARY, FIXTURE_MARKER));
try {
  await promoteJob(appDb, process.argv[2]!, (line) => console.log(line));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  appDb.close();
}
