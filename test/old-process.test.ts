// A server that started before a change keeps answering after it: the frozen server is asked the same
// search before and after `migrate` and `restore` run beside it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";
import {
  backUp,
  changeIndex,
  copyOf,
  frozenServer,
  indexOf,
  printed,
  stateOf,
} from "./helpers/library-commands.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildLegacyLibrary(template.dir);
});
after(() => template.remove());

test("a server that was open during migrate answers the same", async (t) => {
  const library = await copyOf(t, template.dir);
  const server = await frozenServer(t, library);
  const answer = await server.search();

  printed(library, "src/cli.ts", "migrate");
  assert.equal(stateOf(indexOf(library)).state, "current");
  assert.deepStrictEqual(await server.search(), answer);
  await server.close();
});

test("a server that was open during restore answers from the restored index", async (t) => {
  const library = await copyOf(t, template.dir);
  printed(library, "src/cli.ts", "migrate");
  const server = await frozenServer(t, library);
  const answer = await server.search();
  const name = backUp(library);

  changeIndex(library);
  assert.notDeepStrictEqual(await server.search(), answer);
  printed(library, "src/cli.ts", "restore", name);
  assert.deepStrictEqual(await server.search(), answer);
  await server.close();
});
