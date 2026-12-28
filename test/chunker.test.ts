// Characterization of the chunker: what src/ingest/chunk.ts does today, so that a later change cannot
// move a chunk id, a heading path or a cut without a test saying so.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { chunkMarkdown, parseSections } from "../src/ingest/chunk.ts";
import { FIXTURE_SOURCES, makeTempLibrary, writeFixtureFiles } from "./fixtures/library.ts";
import { matchesRecorded, stableJson } from "./helpers/expected.ts";

describe("the chunks of the fixture sources", () => {
  let library: Awaited<ReturnType<typeof makeTempLibrary>>;

  before(async () => {
    library = await makeTempLibrary();
    await writeFixtureFiles(library.dir);
  });

  after(() => library?.remove());

  for (const slug of FIXTURE_SOURCES) {
    test(`${slug} has the recorded ids, heading paths and texts`, async () => {
      const markdown = await readFile(join(library.dir, "markdown", `${slug}.md`), "utf8");
      const chunks = (await chunkMarkdown(markdown, slug)).map(({ id, headings, timestamp, tokens, text }) => ({
        id,
        headings,
        timestamp,
        tokens,
        textSha256: createHash("sha256").update(text).digest("hex"),
      }));
      await matchesRecorded(`chunks/${slug}.json`, stableJson(chunks));
    });
  }
});

const paragraphTexts = (markdown: string) =>
  parseSections(markdown).flatMap((section) => section.paragraphs.map((paragraph) => paragraph.text));

test("a heading of level N replaces the heading path from level N down", () => {
  const paths = (markdown: string) => parseSections(markdown).map((section) => section.headings);

  assert.deepEqual(
    paths("# Book\n\n## Part\n\n### First\n\none\n\n### Second\n\ntwo\n\n## Other part\n\nthree\n\n# Annex\n\nfour\n"),
    [["Book", "Part", "First"], ["Book", "Part", "Second"], ["Book", "Other part"], ["Annex"]],
  );
  // Recorded as it is today, not as a wish: the level says how many names are kept, so after a skipped
  // level the next heading of the same level lands under its sibling.
  assert.deepEqual(paths("# Book\n\n### First\n\none\n\n### Second\n\ntwo\n"), [
    ["Book", "First"],
    ["Book", "First", "Second"],
  ]);
});

test("a timestamp line applies to the next paragraph", async () => {
  const times = (markdown: string) =>
    parseSections(markdown).flatMap((section) => section.paragraphs.map((p) => [p.text, p.timestamp]));

  assert.deepEqual(times("# Talk\nopening\n<!-- t=00:01:10 -->\nfirst\nstill first\n\nsecond\n"), [
    ["opening", null],
    ["first still first", "00:01:10"],
    ["second", null],
  ]);
  // Recorded as it is today: an empty line between the time and its paragraph loses the time.
  assert.deepEqual(times("# Talk\n\n<!-- t=00:02:00 -->\n\nthird\n"), [["third", null]]);

  // A chunk carries the first time among its paragraphs, also when its first paragraph has none.
  const chunks = await chunkMarkdown("# Talk\n\nopening\n\n<!-- t=00:01:10 -->\nfirst\n", "bk");
  assert.deepEqual(
    chunks.map((chunk) => [chunk.text, chunk.timestamp]),
    [["opening\n\nfirst", "00:01:10"]],
  );
});

test("an image line and an empty span anchor are dropped", () => {
  // The dropped image line counts as an empty line, so it also ends the paragraph.
  assert.deepEqual(
    paragraphTexts('# T\n\n<span id="page-1-0"></span>one <span id="page-1-1"></span>two\n![sketch](a.png)\nthree\n'),
    ["one two", "three"],
  );
  assert.deepEqual(paragraphTexts("# T\n\nsee ![sketch](a.png) here\n\n<span>kept</span>\n"), [
    "see ![sketch](a.png) here",
    "<span>kept</span>",
  ]);
  // Recorded as it is today: the image rule needs the line to end at the closing bracket, so trailing
  // spaces or a Windows line end keep the image line.
  assert.deepEqual(paragraphTexts("# T\n\n![a](a.png)  \n\n![b](b.png)\r\nend\n"), [
    "![a](a.png)",
    "![b](b.png) end",
  ]);
});

test("only a paragraph longer than 3,200 characters is cut, with overlap", async () => {
  // Every word is different, so each piece has one possible place in the paragraph.
  const long = Array.from({ length: 1200 }, (_, i) => `w${i}`).join(" ");
  const chunks = await chunkMarkdown(`# T\n\nbefore\n\n${long}\n\nafter\n`, "bk");
  const pieces = chunks.slice(1, -1).map((chunk) => chunk.text);

  assert.deepEqual([chunks[0]!.text, chunks.at(-1)!.text], ["before", "after"]);
  assert.ok(pieces.length > 1);
  assert.ok(pieces.every((piece) => piece.length <= 3200));
  const spans = pieces.map((piece) => [long.indexOf(piece), long.indexOf(piece) + piece.length] as const);
  assert.equal(spans[0]![0], 0);
  assert.equal(spans.at(-1)![1], long.length);
  for (let i = 1; i < spans.length; i++) {
    const overlap = spans[i - 1]![1] - spans[i]![0];
    assert.ok(overlap > 0 && overlap <= 400, `overlap of ${overlap} characters`);
  }

  const lengths = async (...paragraphs: string[]) =>
    (await chunkMarkdown(`# T\n\n${paragraphs.join("\n\n")}\n`, "bk")).map((chunk) => chunk.text.length);
  assert.deepEqual(await lengths("a".repeat(3200)), [3200]);
  assert.deepEqual(await lengths("a".repeat(3201)), [3200, 401]);
  // Paragraphs are packed up to the limit, counting the empty line between them, and are never cut.
  assert.deepEqual(await lengths("a".repeat(1599), "b".repeat(1599)), [3200]);
  assert.deepEqual(await lengths("a".repeat(1599), "b".repeat(1600)), [1599, 1600]);
});

test("a chunk id is the book and the place of the chunk in the whole book", async () => {
  const chunks = await chunkMarkdown("# A\n\none\n\n## B\n\ntwo\n\n# C\n\nthree\n", "bk");

  assert.deepEqual(
    chunks.map((chunk) => [chunk.id, chunk.book, chunk.headings, chunk.text, chunk.tokens]),
    [
      ["bk#0", "bk", ["A"], "one", 1],
      ["bk#1", "bk", ["A", "B"], "two", 1],
      ["bk#2", "bk", ["C"], "three", 2],
    ],
  );
});
