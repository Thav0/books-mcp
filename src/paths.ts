import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

// The library can live anywhere. An empty value counts as not set, so it falls back to the checkout.
export const LIBRARY = process.env.BOOKS_MCP_HOME
  ? resolve(process.env.BOOKS_MCP_HOME)
  : resolve(ROOT, "data");

export const DATA_RAW = resolve(LIBRARY, "raw");
export const DATA_MARKDOWN = resolve(LIBRARY, "markdown");
export const DATA_TMP = resolve(LIBRARY, "tmp");
export const DATA_CHUNKS = resolve(LIBRARY, "chunks");
export const DATA_DB = resolve(LIBRARY, "db");
export const DATA_SNAPSHOTS = resolve(LIBRARY, "snapshots");
export const DATA_EXPERIMENTS = resolve(LIBRARY, "experiments");

// The data folder of a checkout keeps its questions in the committed eval folder beside it. Any other
// library carries its own questions. The folder decides and not the variable, so a second checkout can
// point at the data folder of the first one and still find the committed questions.
export function evalDirOf(library: string): string {
  const beside = resolve(library, "../eval");
  if (basename(library) === "data" && existsSync(resolve(beside, "questions.jsonl"))) return beside;
  return resolve(library, "eval");
}

export const EVAL_DIR = evalDirOf(LIBRARY);

export const FIXTURE_MARKER = ".fixture-library";

export function isFixtureLibrary(library: string = LIBRARY): boolean {
  return existsSync(resolve(library, FIXTURE_MARKER));
}
