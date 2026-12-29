// Whether a source is already in the library, by its file or by its words.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
const { slugs } = await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { changeIdOf, openDatabase } = await import("../src/db.ts");
const { findDuplicates, normalizedTextSha256, readKnownSources, storeTextHashes } = await import(
  "../src/guard/duplicates.ts"
);

const db = openDatabase();
after(async () => {
  db.close();
  await library.remove();
});

const markdownDir = join(library.dir, "markdown");
const stored = () =>
  (db.prepare("select text_sha256 from sources order by slug").all() as { text_sha256: string | null }[]).map(
    (row) => row.text_sha256,
  );

test("the same words with other Markdown marks give the same hash, and one changed word gives another", () => {
  const one = [
    "# Harbour Log",
    "## Lamps",
    "Trim the *wick* at dusk and note the weather.",
    "- the ledger",
    "- the [tide table](tables/tide_(old).md)",
    "![a lamp](images/lamp.png)",
    "The caf\u00E9 opens.",
  ].join("\n\n");
  const other = [
    "Harbour Log",
    "===========",
    "<!-- t=00:01:05 -->",
    "### **Lamps**",
    "Trim the _wick_ at\ndusk and note\nthe weather.",
    "* the LEDGER\n* the [tide table](https://lamps.example/t)",
    "![a lamp](https://lamps.example/other.png)",
    "The cafe\u0301 opens.",
  ].join("\n");
  assert.equal(normalizedTextSha256(one), normalizedTextSha256(other));
  assert.notEqual(normalizedTextSha256(one.replace("dusk", "dawn")), normalizedTextSha256(one));
  assert.equal(normalizedTextSha256("Lamp 2!"), createHash("sha256").update("lamp2").digest("hex"));
  // An image with its alt text counts for nothing, so a format that drops images gives the same hash.
  assert.equal(normalizedTextSha256("The lamp ![a brass lamp](lamp.png) burns."), normalizedTextSha256("The lamp burns."));
  // A compatibility character, such as a ligature, is the same word as its letters.
  assert.equal(normalizedTextSha256("\uFB02ag"), normalizedTextSha256("flag"));
});

test("a library from before the hashes gets them from its Markdown, and nothing is written", async () => {
  assert.deepEqual(stored(), slugs.map(() => null));
  const first = readKnownSources(db, markdownDir);
  assert.deepEqual(
    first.sources.map((source) => source.slug),
    [...slugs].sort(),
  );
  assert.equal(first.computed.length, slugs.length);
  assert.deepEqual(first.missing, []);
  for (const source of first.sources) assert.match(source.textSha256!, /^[0-9a-f]{64}$/);
  assert.deepEqual(stored(), slugs.map(() => null));

  const gone = [...slugs].sort()[0]!;
  await rm(join(markdownDir, `${gone}.md`));
  const second = readKnownSources(db, markdownDir);
  assert.deepEqual(second.missing, [gone]);
  assert.equal(second.sources[0]!.textSha256, null);
  assert.equal(second.computed.length, slugs.length - 1);
});

test("storing the hashes fills the empty rows in one step and keeps the change id", () => {
  const { computed, missing } = readKnownSources(db, markdownDir);
  const changeId = changeIdOf(db);

  // The second row cannot be written, so the first one is not written either.
  const broken = [computed[0]!, { slug: Symbol() as unknown as string, textSha256: "x" }];
  assert.throws(() => storeTextHashes(db, broken));
  assert.deepEqual(stored(), slugs.map(() => null));

  assert.equal(storeTextHashes(db, computed), computed.length);
  const again = readKnownSources(db, markdownDir);
  assert.deepEqual(again.computed, []);
  assert.deepEqual(again.missing, missing);
  assert.equal(changeIdOf(db), changeId);

  // A hash that is there already stays.
  assert.equal(storeTextHashes(db, computed.map((row) => ({ ...row, textSha256: "other" }))), 0);
  assert.ok(!stored().includes("other"));
});

test("a duplicate is found by the file or by the words, each source once", () => {
  const known = [
    { slug: "lamps", originSha256: "f1", textSha256: "t1" },
    { slug: "ropes", originSha256: "f2", textSha256: "t1" },
    { slug: "tides", originSha256: null, textSha256: null },
    { slug: "wicks", originSha256: "f3", textSha256: "t3" },
  ];
  assert.deepEqual(findDuplicates(known, { fileSha256: "f1", textSha256: "t1" }), [
    { slug: "lamps", by: "file" },
    { slug: "ropes", by: "text" },
  ]);
  assert.deepEqual(findDuplicates(known, { fileSha256: "f3" }), [{ slug: "wicks", by: "file" }]);
  assert.deepEqual(findDuplicates(known, { textSha256: "t3" }), [{ slug: "wicks", by: "text" }]);
  assert.deepEqual(findDuplicates(known, { fileSha256: "new", textSha256: "new" }), []);
  assert.deepEqual(findDuplicates(known, {}), []);
  assert.deepEqual(findDuplicates(known, { fileSha256: null as unknown as string }), []);
});
