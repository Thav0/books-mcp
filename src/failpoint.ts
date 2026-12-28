// Points where a test kills the process, to prove that a run which stops there leaves the library
// working. They work on a fixture library only, so the real library can never be hit.
import { isFixtureLibrary } from "./paths.ts";

export function isFailpointSet(name: string): boolean {
  return process.env.BOOKS_MCP_FAIL_AT === name && isFixtureLibrary();
}

export function failpoint(name: string): void {
  // SIGKILL, so that no handler and no finally block runs, as in a real crash.
  if (isFailpointSet(name)) process.kill(process.pid, "SIGKILL");
}
