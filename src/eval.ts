// Asks every golden question and prints how many found their source. The work is in src/quality/eval.ts.
import { evalCommand } from "./quality/eval.ts";

if (process.argv[1] === import.meta.filename) await evalCommand(process.argv.slice(2), console.log);
