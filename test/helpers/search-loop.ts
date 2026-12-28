// A second process that searches one index again and again until its standard input ends, and then says how
// long its slowest search took and how many states of the index it saw.
import { setImmediate } from "node:timers/promises";
import { changeIdOf, openIndex } from "../../src/db.ts";
import { searchHybrid } from "../../src/search.ts";

const db = openIndex(process.argv[2]!, { readOnly: true });
const search = () => searchHybrid(db, "lantern wick foghorn", 5);

let ended = false;
process.stdin.on("end", () => (ended = true)).resume();
// The first search prepares everything, so it is not measured.
await search();
console.log(JSON.stringify({ ready: true }));

let slowest = 0;
const states = new Set<string>();
// One more search after the end was noticed, so the state after the last write is seen too.
for (let last = false; !last; ) {
  last = ended;
  states.add(changeIdOf(db));
  const startedAt = performance.now();
  await search();
  slowest = Math.max(slowest, performance.now() - startedAt);
  // Lets the end of standard input in.
  await setImmediate();
}
db.close();
console.log(JSON.stringify({ slowest, states: states.size }));
