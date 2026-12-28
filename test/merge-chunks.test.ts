// Small chunks join a neighbour of their own section. The cases are hand made lists, so that each rule is
// seen alone, and one Markdown text goes through the whole chunker.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Chunk, chunkMarkdown, estimateTokens, mergeSmallChunks } from "../src/ingest/chunk.ts";

const LIMIT_OF_CHUNKER = 3200;
const MIN = 50;
const LIMIT = LIMIT_OF_CHUNKER + 4 * MIN;

// `length` letters of one kind, so a test reads which chunk ended up where.
const text = (letter: string, length: number) => letter.repeat(length);

function chunk(position: number, words: string, headings = ["Log", "Watch"], timestamp: string | null = null): Chunk {
  return { id: `log#${position}`, book: "log", headings, text: words, timestamp, tokens: estimateTokens(words) };
}

const big = (position: number, headings?: string[], timestamp?: string | null) =>
  chunk(position, text("b", 800), headings, timestamp);
const small = (position: number, letter: string, headings?: string[], timestamp?: string | null) =>
  chunk(position, text(letter, 40), headings, timestamp);

const texts = (chunks: Chunk[]) => chunks.map((c) => c.text);

test("a small chunk joins the one before it in the same section", () => {
  const merged = mergeSmallChunks([big(0), small(1, "s"), big(2)], MIN);

  assert.deepEqual(texts(merged), [`${text("b", 800)}\n\n${text("s", 40)}`, text("b", 800)]);
  assert.equal(merged[0]!.tokens, estimateTokens(merged[0]!.text));
});

test("with no chunk of its section before it, a small chunk joins the one after it", () => {
  const merged = mergeSmallChunks([big(0, ["Log", "Other"]), small(1, "s"), big(2)], MIN);

  assert.deepEqual(texts(merged), [text("b", 800), `${text("s", 40)}\n\n${text("b", 800)}`]);
  assert.deepEqual(merged[1]!.headings, ["Log", "Watch"]);
});

test("a small chunk that is alone in its section stays, and a path is compared heading by heading", () => {
  // A longer path below the same one is another section, on both sides.
  const deeper = [big(0), small(1, "s", ["Log", "Watch", "Night"]), big(2)];
  assert.deepEqual(mergeSmallChunks(deeper, MIN), deeper);

  // Two paths that read the same when joined are not the same path.
  const joined = [big(0, ["Log", "Watch"]), small(1, "s", ["Log Watch"]), big(2, ["Log", "Watch"])];
  assert.deepEqual(mergeSmallChunks(joined, MIN), joined);
});

test("a join that would pass the limit goes to the other side, or the chunk stays", () => {
  const fullBefore = chunk(0, text("f", LIMIT - 41));
  const after = mergeSmallChunks([fullBefore, small(1, "s"), big(2)], MIN);
  assert.deepEqual(texts(after), [fullBefore.text, `${text("s", 40)}\n\n${text("b", 800)}`]);

  const both = [fullBefore, small(1, "s"), chunk(2, text("g", LIMIT - 41))];
  assert.deepEqual(mergeSmallChunks(both, MIN), both);

  // Exactly the limit is allowed.
  const exact = mergeSmallChunks([chunk(0, text("f", LIMIT - 42)), small(1, "s")], MIN);
  assert.equal(exact.length, 1);
  assert.equal(exact[0]!.text.length, LIMIT);
});

test("small chunks in a row join into one, forward when nothing is before them", () => {
  const list = [small(0, "x"), small(1, "y"), small(2, "z"), big(3)];

  const merged = mergeSmallChunks(list, MIN);

  assert.deepEqual(texts(merged), [[text("x", 40), text("y", 40), text("z", 40), text("b", 800)].join("\n\n")]);
});

test("the ids are the positions after the merge", () => {
  const merged = mergeSmallChunks([big(0), small(1, "s"), big(2), small(3, "t", ["Log", "End"])], MIN);

  assert.deepEqual(merged.map((c) => c.id), ["log#0", "log#1", "log#2"]);
});

test("a joined chunk has the first timestamp that there is, in reading order", () => {
  const at = (first: string | null, second: string | null) =>
    mergeSmallChunks([big(0, undefined, first), small(1, "s", undefined, second)], MIN)[0]!.timestamp;

  assert.equal(at("00:01:00", "00:02:00"), "00:01:00");
  assert.equal(at(null, "00:02:00"), "00:02:00");
  assert.equal(at(null, null), null);
  // The small one is the first of the two when it joins the chunk after it.
  const forward = mergeSmallChunks([small(0, "s", undefined, "00:00:05"), big(1, undefined, "00:00:09")], MIN);
  assert.equal(forward[0]!.timestamp, "00:00:05");
});

test("the list that is given is not changed", () => {
  const list = [small(0, "s"), big(1), small(2, "t")];
  const copy = structuredClone(list);

  const merged = mergeSmallChunks(list, MIN);

  assert.equal(merged.length, 1);
  assert.deepEqual(list, copy);
});

test("a list with no small chunk comes back equal, and a minimum of 0 changes nothing", () => {
  const large = [big(0), big(1)];
  assert.deepEqual(mergeSmallChunks(large, MIN), large);

  const withSmall = [big(0), small(1, "s"), small(2, "t")];
  assert.deepEqual(mergeSmallChunks(withSmall, 0), withSmall);
});

// A paragraph that fills a chunk, then one too short to fit beside it, under one heading.
const sentence = "The keeper of the watch writes the lamp oil and the tide into the blue ledger.";
const FILLING = Array.from({ length: 40 }, () => sentence).join(" ");
const MARKDOWN = `# Harbour Log

## Watch

${FILLING}

The mate signs below the last line of the page before leaving the shed.

## Slate

The porter leaves a note.
`;

test("the chunker merges only when it is asked to", async () => {
  assert.ok(FILLING.length <= LIMIT_OF_CHUNKER && FILLING.length > LIMIT_OF_CHUNKER - 100);

  const plain = await chunkMarkdown(MARKDOWN, "log");
  const merged = await chunkMarkdown(MARKDOWN, "log", { mergeUnder: MIN });

  assert.equal(plain.length, 3);
  assert.equal(plain[1]!.text, "The mate signs below the last line of the page before leaving the shed.");
  assert.deepEqual(texts(merged), [`${FILLING}\n\nThe mate signs below the last line of the page before leaving the shed.`, "The porter leaves a note."]);
  assert.deepEqual(merged.map((c) => c.id), ["log#0", "log#1"]);
  // Only the one chunk of its section is left under the minimum.
  assert.deepEqual(merged.filter((c) => c.tokens < MIN).map((c) => c.headings.at(-1)), ["Slate"]);
});
