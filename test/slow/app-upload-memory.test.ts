// How large the app process gets while it takes a large file, by hand: `pnpm test:slow`. The body goes to disk
// as a stream and the file is opened in a child process, so the size of the app must not follow the size of
// the file.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppInfo, UploadView } from "../../src/app/contract.ts";
import { buildFixtureLibrary, makeTempLibrary } from "../fixtures/library.ts";
import { startAppOnCopy } from "../helpers/app.ts";

const MB = 1024 * 1024;
const FILE_BYTES = 200 * MB;
const LIMIT_BYTES = 300 * MB;

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

// Invented lines in blocks of about 64 KB, to the exact size.
async function* lines() {
  let line = 0;
  for (let sent = 0; sent < FILE_BYTES; ) {
    let block = "";
    while (block.length < 64 * 1024) block += `The keeper trims the wick at dusk and writes hour ${line++} in the ledger.\n`;
    const piece = Buffer.from(block).subarray(0, FILE_BYTES - sent);
    sent += piece.length;
    yield piece;
  }
}

test("the app stays under 300 MB while it takes a file of 200 MB", async (t) => {
  const { app } = await startAppOnCopy(t, template.dir);
  const rss = async () => (await app.json<AppInfo>("/api/app")).rssBytes;
  let largest = await rss();
  console.log(`rss before the upload: ${Math.round(largest / MB)} MB`);

  const started = performance.now();
  let done = false;
  const request = { method: "POST", body: ReadableStream.from(lines()), duplex: "half" as const };
  const answer = app.json<UploadView>("/api/uploads?name=ledger.md", request).finally(() => (done = true));
  while (!done) {
    largest = Math.max(largest, await rss());
    await sleep(200);
  }
  const view = await answer;
  const seconds = (performance.now() - started) / 1000;
  console.log(`largest rss while it uploaded: ${Math.round(largest / MB)} MB, in ${seconds.toFixed(1)} seconds`);
  assert.equal(view.bytes, FILE_BYTES);
  assert.equal(view.refused, null);
  assert.ok(largest <= LIMIT_BYTES, `the app grew to ${Math.round(largest / MB)} MB`);
});
