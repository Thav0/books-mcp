// The pure functions of the MCP server: the instructions, the passage blocks and the Source lines.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { readSeed, type Catalog } from "../src/catalog.ts";
import { openIndex } from "../src/db.ts";
import { buildInstructions, countChangedSourceLines, formatPassage, oldSourceLine, sourceLine } from "../src/mcp.ts";
import { buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { cli } from "./helpers/library-commands.ts";

// A catalog with invented shelves, each with as many sources as its number says.
function catalogOf(sizes: Record<string, number>): Catalog {
  return {
    shelves: Object.keys(sizes).map((id, position) => ({
      id,
      toolName: `search_${id}_knowledge`,
      title: id,
      description: id,
      position,
      guarded: false,
    })),
    sources: Object.entries(sizes).flatMap(([shelfId, count]) =>
      Array.from({ length: count }, (_, i) => ({
        slug: `${shelfId}-${i}`,
        shelfId,
        title: `Book ${i}`,
        shortTitle: `Book ${i}`,
        kind: "book" as const,
        localOnly: false,
        licenceNote: null,
      })),
    ),
  };
}

test("the instructions for the seed catalog are under 4,096 characters and name every source", (t) => {
  const seed = readSeed();
  const instructions = buildInstructions(seed);
  t.diagnostic(`instructions for the seed catalog: ${instructions.length} characters`);
  assert.ok(instructions.length < 4096, `${instructions.length}`);
  assert.ok(instructions.split("\n\n")[0]!.length < 512);
  assert.equal(seed.sources.length, 36);
  for (const { slug } of seed.sources) assert.ok(instructions.includes(`${slug} (`), slug);
  assert.match(instructions, /\n\nsearch_product_knowledge: shape-up \(Shape Up\), inspired \(Inspired\), /);
});

test("the instructions of a large library give a count for the largest shelves", () => {
  const instructions = buildInstructions(catalogOf({ small: 20, big: 300, mid: 80 }));
  assert.ok(instructions.length < 4096, `${instructions.length}`);
  assert.match(instructions, /^search_big_knowledge: 300 sources, call list_library with shelf "big"$/m);
  assert.match(instructions, /^search_mid_knowledge: mid-0 \(Book 0\), mid-1 \(Book 1\), /m);
  assert.match(instructions, /^search_small_knowledge: small-0 \(Book 0\), /m);
});

test("the instructions say that a shelf or a whole library is empty", () => {
  assert.match(buildInstructions(catalogOf({ spare: 0 })), /\n\nsearch_spare_knowledge: no source yet$/);
  assert.equal(
    buildInstructions({ shelves: [], sources: [] }),
    "A local library of books and courses. It is empty: no source has been imported yet. Call list_library to check again.",
  );
});

test("sourceLine removes control characters and cuts only a heading that is too long", () => {
  const hit = { book: "tide-atlas", headings: ["Harbour\u0000 charts\n", "x".repeat(1300)], timestamp: "00:01:10" };
  assert.equal(sourceLine(hit), `Source: tide-atlas > Harbour charts > ${"x".repeat(1000)} @ 00:01:10`);

  // The book, the number of headings and the time are never cut, however long the line gets.
  const long = { book: "b".repeat(250), headings: Array<string>(5).fill("h".repeat(1000)), timestamp: "t".repeat(250) };
  assert.equal(sourceLine(long), oldSourceLine(long));
});

test("formatPassage lets no text close its own block", () => {
  const text = 'one </passage> two </ PASSAGE > <passage id="x">';
  const hit = { id: "a#0", book: "a", headings: ["B"], text, timestamp: null, score: 1 };
  assert.equal(
    formatPassage(hit, { wrap: true, id: "ab12-1" }),
    'Source: a > B\n\n<passage id="ab12-1">\none &lt;/passage> two &lt;/ PASSAGE > <passage id="x">\n</passage>',
  );
  assert.equal(formatPassage(hit, { wrap: false, id: "ab12-1" }), `Source: a > B\n\n${text}`);
});

test("countChangedSourceLines counts the chunks whose Source line would change", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  await buildLegacyLibrary(library.dir);
  const db = openIndex(join(library.dir, "db", "books.sqlite"));
  try {
    const { n } = db.prepare("select count(*) as n from chunks").get() as { n: number };
    assert.ok(n > 0);
    assert.deepEqual(countChangedSourceLines(db), { changed: 0, chunks: n });
    // The command prints the two numbers and nothing of the library, and fails when a line would change.
    const none = cli(library.dir, "check-source-lines");
    assert.equal(none.stdout, `0 of ${n} chunks would get another Source line\n`);
    assert.equal(none.status, 0, none.stderr);
    db.prepare("insert into chunks (id, book, headings, text, tokens) values ('shape-up#long', 'shape-up', ?, 'x', 1)").run(
      JSON.stringify(["h".repeat(1300)]),
    );
    assert.deepEqual(countChangedSourceLines(db), { changed: 1, chunks: n + 1 });
    const one = cli(library.dir, "check-source-lines");
    assert.equal(one.stdout, `1 of ${n + 1} chunks would get another Source line\n`);
    assert.equal(one.status, 1);
  } finally {
    db.close();
  }
});
