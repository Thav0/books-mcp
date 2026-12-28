// Every test process loads this file with --import, before any other module.
// It imports nothing from src/: src/paths.ts reads the library folder once, so loading it here would
// fix the folder before this file has set it.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

process.env.BOOKS_MCP_EMBEDDER = "fake";

const home = process.env.BOOKS_MCP_HOME;
if (!home) {
  // A test that forgets to make its own library fails loudly, and never reaches the data folder of a checkout.
  process.env.BOOKS_MCP_HOME = join(tmpdir(), `books-mcp-no-library-${process.pid}`);
} else if (existsSync(home) && !existsSync(join(home, ".fixture-library"))) {
  // A folder that does not exist passes: the test runner hands the placeholder above to its own processes.
  throw new Error(`tests only run on a fixture library, and ${resolve(home)} has no .fixture-library marker`);
}
