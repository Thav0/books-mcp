// How long the app takes to start, by hand: `pnpm test:slow`. The first answer must come at once, because the
// start loads no model.
import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { after, before, test } from "node:test";
import { buildFixtureLibrary, makeTempLibrary } from "../fixtures/library.ts";
import { startApp } from "../helpers/app.ts";

const FIRST_ANSWER_MS = 300;

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

test("the first answer comes within 300 ms of the address line", async (t) => {
  const library = await makeTempLibrary();
  cpSync(template.dir, library.dir, { recursive: true });
  const started = performance.now();
  const app = await startApp(t, library.dir);
  const addressed = performance.now();
  // The removal is registered after the stop of the app, as in startAppOnCopy.
  t.after(library.remove);
  await app.json("/api/app");
  const answered = performance.now();
  const toAnswer = answered - addressed;
  console.log(`start to the address line: ${Math.round(addressed - started)} ms`);
  console.log(`address line to the answer of GET /api/app: ${Math.round(toAnswer)} ms`);
  assert.ok(toAnswer <= FIRST_ANSWER_MS, `the first answer took ${Math.round(toAnswer)} ms`);
});
