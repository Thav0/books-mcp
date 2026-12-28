// The rules of the guard: what each one takes for a block, a warning or a note, first from hand-made lists, then
// from runs over the fixture index and a copy of it with a change made by hand.
import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { Db } from "../src/db.ts";
import type { GoldenQuestion, GuardQuery } from "../src/quality/golden.ts";
import type { GuardResult, QueryLists } from "../src/quality/guard.ts";
import type { SnapshotItem } from "../src/quality/snapshot.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { openIndex } = await import("../src/db.ts");
const { runEval } = await import("../src/quality/eval.ts");
const { readGolden, readGuardQueries } = await import("../src/quality/golden.ts");
const { findingKey, formatGuard, judgeLists, replaySnapshots, runGuard } = await import("../src/quality/guard.ts");
const { searchVector } = await import("../src/search.ts");
const { indexOf, inspect } = await import("./helpers/library-commands.ts");

after(library.remove);

const golden = readGolden(join(library.dir, "eval"));
const guardQueries = readGuardQueries(join(library.dir, "eval"));
const questionOf = (text: string) => golden.find((g) => g.question === text)!;

const idsOfSection = (db: Db, slug: string, heading: string) =>
  (db.prepare("select id from chunks where book = ? and headings like ?").all(slug, `%${heading}%`) as { id: string }[]).map(
    (row) => row.id,
  );

function dropChunk(db: Db, id: string): void {
  for (const table of ["chunks_vec", "chunks_fts", "chunks"]) db.prepare(`delete from ${table} where id = ?`).run(id);
}

function dropSection(db: Db, slug: string, heading: string): void {
  const ids = idsOfSection(db, slug, heading);
  assert.ok(ids.length, `${slug} has no section "${heading}"`);
  for (const id of ids) dropChunk(db, id);
}

type Change = {
  slug?: string; // the source that plays the incoming one
  both?: (db: Db) => void; // made in both indexes
  change?: (copy: Db) => void; // made in the copy before its chunk file is written
  breakCopy?: (copy: Db) => void; // made after it
  questions?: readonly GoldenQuestion[];
  queries?: readonly GuardQuery[];
  live?: "none" | "empty";
  onProgress?: (done: number, total: number) => void;
};

// The guard on a copy of the fixture index and a second copy with a change. The chunk file lists the chunks
// that the changed copy holds of the incoming source.
async function guarded(t: TestContext, options: Change = {}): Promise<GuardResult> {
  const { slug = "inspired", questions = golden, queries = guardQueries } = options;
  const folder = await makeTempLibrary();
  const liveFile = join(folder.dir, "live.sqlite");
  const copyFile = join(folder.dir, "copy.sqlite");
  if (options.live !== "empty") cpSync(indexOf(library.dir), liveFile);
  cpSync(indexOf(library.dir), copyFile);
  const live = openIndex(liveFile);
  const copy = openIndex(copyFile);
  t.after(async () => {
    live.close();
    copy.close();
    await folder.remove();
  });
  if (options.both) for (const db of [live, copy]) options.both(db);
  options.change?.(copy);
  const chunkFile = join(folder.dir, `${slug}.jsonl`);
  const rows = copy.prepare("select id from chunks where book = ?").all(slug);
  writeFileSync(chunkFile, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  options.breakCopy?.(copy);
  return runGuard({
    live: options.live === "none" ? null : live,
    copy,
    slug,
    shelfId: "product",
    chunkFile,
    golden: questions,
    guardQueries: queries,
    onProgress: options.onProgress,
  });
}

const rulesOf = (result: GuardResult, rule: string) => result.findings.filter((f) => f.rule === rule);

const FIVE = ["a", "b", "c", "d", "e"];
const lists = (hybrid: string[], rest: Partial<QueryLists> = {}): QueryLists => ({
  vector: FIVE,
  hybrid,
  fts: FIVE,
  ...rest,
});
const judge = (isDestination: boolean, before: QueryLists, after: QueryLists, expectedLost?: boolean) =>
  judgeLists({ shelf: "s", query: "q", isDestination, before, after, expectedLost }).map((f) => `${f.level} ${f.rule}`);

test("rule 2: another shelf blocks when its vector list is not the same list", () => {
  const swapped = lists(FIVE, { vector: ["b", "a", "c", "d", "e"] });
  assert.deepEqual(judge(false, lists(FIVE), swapped), ["block vector-changed"]);
  assert.deepEqual(judge(false, lists(FIVE), lists(FIVE)), []);
  // The destination shelf is expected to change.
  assert.deepEqual(judge(true, lists(FIVE), swapped), []);
  const [finding] = judgeLists({ shelf: "s", query: "q", isDestination: false, before: lists(FIVE), after: swapped });
  assert.deepEqual([finding!.shelf, finding!.query, finding!.before, finding!.after], ["s", "q", FIVE, swapped.vector]);
});

test("rule 5: a guard query of the destination shelf warns under half of its top 5 or with another rank 1", () => {
  const before = lists(FIVE);
  assert.deepEqual(judge(true, before, lists(["a", "b", "c", "x", "y"])), []);
  assert.deepEqual(judge(true, before, lists(["a", "b", "x", "y", "z"])), ["warn shelf-top5-moved"]);
  assert.deepEqual(judge(true, before, lists(["b", "a", "c", "d", "e"])), ["warn shelf-top5-moved"]);
  assert.deepEqual(judge(true, before, lists(["a", "c", "b", "e", "d"])), []);
  // Half of four is not under half, and a new shelf has nothing to lose.
  assert.deepEqual(judge(true, lists(["a", "b", "c", "d"]), lists(["a", "b", "x", "y"])), []);
  assert.deepEqual(judge(true, lists([]), lists(FIVE)), []);
  const [finding] = judgeLists({ shelf: "s", query: "q", isDestination: true, before, after: lists(["x", "a", "b"]) });
  assert.deepEqual([finding!.before, finding!.after], [FIVE, ["x", "a", "b"]]);
});

test("rule 6: another shelf warns when a passage is gone or another one is first", () => {
  const before = lists(FIVE);
  assert.deepEqual(judge(false, before, lists(["a", "b", "c", "d", "x"])), ["warn other-shelf-top5-moved"]);
  assert.deepEqual(judge(false, before, lists(["b", "a", "c", "d", "e"])), ["warn other-shelf-top5-moved"]);
  // One step short of it: the same passages and the same first one, which is a note.
  assert.deepEqual(judge(false, before, lists(["a", "c", "b", "d", "e"])), ["note other-shelf-order"]);
  assert.deepEqual(judge(false, before, lists(["a", "b", "c", "d", "x"]), true), []);
  assert.deepEqual(judge(false, before, lists(["b", "a", "c", "d", "e"]), true), []);
});

test("rule 7: another order or another text search list is a note", () => {
  const before = lists(FIVE);
  assert.deepEqual(judge(false, before, lists(["a", "b", "c", "e", "d"])), ["note other-shelf-order"]);
  assert.deepEqual(judge(false, before, lists(FIVE, { fts: ["a", "b"] })), ["note other-shelf-order"]);
  assert.deepEqual(judge(false, before, lists(FIVE)), []);
  assert.deepEqual(judge(true, before, lists(FIVE, { fts: ["a", "b"] })), []);
});

test("one finding is the same one by what the owner reads of it: rule, shelf, query, sentence and the list after", () => {
  const finding = { level: "warn" as const, rule: "shelf-top5-moved" as const, shelf: "s", query: "q", message: "one", after: ["a"] };
  assert.equal(findingKey(finding), findingKey({ ...finding, before: ["a"] }));
  // A yes to one sentence is not a yes to another one about the same query, and neither to another list.
  for (const other of [{ rule: "golden-lost" as const }, { shelf: "t" }, { query: null }, { message: "two" }, { after: ["b"] }]) {
    assert.notEqual(findingKey(finding), findingKey({ ...finding, ...other }));
  }
});

test("a copy that is the same as the live index gives no finding, and each query is one step", async (t) => {
  const steps: string[] = [];
  const result = await guarded(t, {
    queries: [...guardQueries, guardQueries[0]!],
    onProgress: (done, total) => steps.push(`${done}/${total}`),
  });
  assert.deepEqual(result.findings, []);
  assert.deepEqual([result.blocks, result.warnings, result.notes], [0, 0, 0]);
  // The two questions of the incoming source are not compared, and a guard query that is twice there counts once.
  assert.deepEqual(result.compared, { golden: 10, guardQueries: 6 });
  assert.equal(result.incoming.length, 2);
  assert.equal(steps.length, 18);
  assert.equal(steps.at(-1), "18/18");
  assert.equal(result.version, 1);
  assert.deepEqual([result.slug, result.shelfId], ["inspired", "product"]);
});

test("the guard queries of the destination shelf are compared when no shelf is guarded", async (t) => {
  const result = await guarded(t, { both: (db) => db.exec("update shelves set guarded = 0") });
  assert.equal(result.compared.guardQueries, 3);
});

test("rule 1 covers a shelf that is not guarded and that the source does not join", async (t) => {
  const result = await guarded(t, {
    both: (db) => db.exec("update shelves set guarded = 0 where id = 'ai'"),
    change: (copy) => dropSection(copy, "the-ai-playbook", "Kiln firing"),
  });
  assert.equal(result.compared.guardQueries, 3);
  const lost = rulesOf(result, "golden-lost");
  assert.deepEqual(lost.map((f) => [f.level, f.shelf, f.query]), [["block", "ai", "bisque cone soak"]]);
  assert.ok(lost[0]!.before!.length && lost[0]!.after!.length);
  // The golden questions of another shelf go through rule 2, and the block already says what rule 6 would.
  assert.ok(rulesOf(result, "vector-changed").some((f) => f.query === "bisque cone soak"));
  assert.ok(!rulesOf(result, "other-shelf-top5-moved").some((f) => f.query === "bisque cone soak"));
  assert.equal(result.blocks, result.findings.filter((f) => f.level === "block").length);
  const lines = formatGuard(result);
  assert.match(lines[0]!, /^guard: \d+ blocks, \d+ warnings, \d+ notes \(\d+ golden questions and 3 guard queries compared, \d+ ms\)$/);
  assert.ok(!lines.some((line) => line.includes("nothing stands in the way")));
  const at = lines.findIndex((line) => line.startsWith('  block golden-lost [ai] "bisque cone soak": '));
  assert.ok(at > 0, lines.join("\n"));
  assert.equal(lines[at + 1], `    before: ${lost[0]!.before!.join(" ")}`);
  assert.equal(lines[at + 2], `    after:  ${lost[0]!.after!.join(" ")}`);
});

test("a chunk gone from another shelf is a vector-changed block", async (t) => {
  const index = openIndex(indexOf(library.dir), { readOnly: true });
  const ai = ["the-ai-playbook", "ai-engineering", "ai-evals-course-lectures"];
  const [nearest] = await searchVector(index, "celadon sieve", 1, ai);
  index.close();
  const result = await guarded(t, { change: (copy) => dropChunk(copy, nearest!.id) });
  const changed = rulesOf(result, "vector-changed").find((f) => f.query === "celadon sieve")!;
  assert.deepEqual([changed.level, changed.shelf], ["block", "ai"]);
  assert.equal(changed.before![0], nearest!.id);
  assert.ok(!changed.after!.includes(nearest!.id));
});

test("a guard query of the destination shelf whose first passage is gone warns, a golden question does not", async (t) => {
  const result = await guarded(t, {
    slug: "lean-analytics",
    change: (copy) => {
      dropSection(copy, "shape-up", "Tide tables");
      dropSection(copy, "shape-up", "Mooring ropes");
    },
  });
  const moved = rulesOf(result, "shelf-top5-moved");
  assert.ok(moved.some((f) => f.query === "ebb neap sandbar" && f.level === "warn" && f.shelf === "product"));
  assert.ok(moved.every((f) => guardQueries.some((q) => q.query === f.query)), "rule 5 is for guard queries only");
});

const INDEX_BREAKS: [string, string, (copy: Db) => void, RegExp][] = [
  ["no row", "chunks_fts", (copy) => copy.exec(`delete from chunks_fts where ${ONE}`), /1 without exactly one row in chunks_fts/],
  ["no row", "chunks_vec", (copy) => copy.exec(`delete from chunks_vec where ${ONE}`), /1 without exactly one row in chunks_vec/],
  ["a second row", "chunks_fts", (copy) => copy.exec(`insert into chunks_fts select * from chunks_fts where ${ONE}`), /in chunks_fts/],
  [
    "a row too many",
    "chunks",
    (copy) => copy.exec("insert into chunks (id, book, headings, text, tokens) values ('old', 'inspired', '[]', 'x', 1)"),
    /\d+ rows of this source in chunks/,
  ],
];
const ONE = "id = (select id from chunks where book = 'inspired' order by id limit 1)";

for (const [what, table, breakCopy, message] of INDEX_BREAKS) {
  test(`rule 3: ${what} of the new source in ${table} is a row-count block`, async (t) => {
    const result = await guarded(t, { breakCopy });
    const [finding, ...more] = rulesOf(result, "row-count");
    assert.deepEqual([finding?.level, finding?.shelf, finding?.query, more.length], ["block", "product", null, 0]);
    assert.match(finding!.message, message);
  });
}

test("rule 4 warns when MRR of the shelf fell by more than 0.02, without the questions of the new source", async (t) => {
  const kept = questionOf("hawser splice bollard");
  const gone = questionOf("depot headway terminus");
  const own = golden.filter((g) => g.book === "inspired");
  const elsewhere = questionOf("bisque cone soak");
  const index = openIndex(indexOf(library.dir), { readOnly: true });
  const ranks = (await runEval(index, [kept, gone])).results.map((r) => r.modes.hybrid.rank);
  index.close();
  assert.deepEqual(ranks, [1, 1]);

  const run = (times: number) =>
    guarded(t, {
      questions: [...Array<GoldenQuestion>(times).fill(kept), gone, ...own, elsewhere],
      queries: [],
      change: (copy) => {
        dropSection(copy, "lean-analytics", "Tram timetables");
        dropSection(copy, "inspired", "Orchard irrigation");
        dropSection(copy, "the-ai-playbook", "Kiln firing");
      },
    });
  // One lost of 50 is a fall of 0.02, and one lost of 49 is a fall of more.
  assert.deepEqual(rulesOf(await run(49), "mrr-fell"), []);
  const [fell] = rulesOf(await run(48), "mrr-fell");
  assert.deepEqual([fell!.level, fell!.shelf, fell!.query], ["warn", "product", null]);
  assert.match(fell!.message, /from 1\.000 to 0\.980 over 49 golden questions/);
});

test("the golden questions of the new source are listed with their result, and a miss blocks and warns nothing", async (t) => {
  const result = await guarded(t, {
    slug: "shape-up",
    change: (copy) => dropSection(copy, "shape-up", "Lighthouse logs"),
  });
  assert.deepEqual(
    result.incoming.map(({ question, rank, verdict }) => [question, rank, verdict]),
    [
      ["Who trims lantern wick when foghorn sounds?", null, "wrong label"],
      ["hawser splice bollard", 1, null],
    ],
  );
  assert.deepEqual([result.blocks, result.warnings], [0, 0], formatGuard(result).join("\n"));
  const lines = formatGuard(result);
  assert.equal(lines[1], "guard: nothing stands in the way of a promote");
  assert.ok(lines.includes('  new source, "Who trims lantern wick when foghorn sounds?": miss (wrong label)'));
  assert.ok(lines.includes('  new source, "hawser splice bollard": rank 1'));
});

for (const live of ["none", "empty"] as const) {
  test(`with a live index that is ${live} only rule 3 runs`, async (t) => {
    const result = await guarded(t, {
      live,
      change: (copy) => dropSection(copy, "shape-up", "Mooring ropes"),
      breakCopy: (copy) => copy.exec(`delete from chunks_fts where ${ONE}`),
    });
    assert.deepEqual(result.findings.map((f) => f.rule), ["row-count"]);
    assert.deepEqual(result.compared, { golden: 0, guardQueries: 0 });
    assert.equal(result.liveChangeId, null);
    assert.equal(result.incoming.length, 2);
  });
}

test("the result says which state of the live index it was compared with", async (t) => {
  const changeId = inspect(indexOf(library.dir), (db) =>
    (db.prepare("select value from meta where key = 'change_id'").get() as { value: string }).value,
  );
  assert.equal((await guarded(t)).liveChangeId, changeId);
});

test("formatGuard lists every block before every warning, and only counts the notes", () => {
  const finding = (level: "block" | "warn" | "note", rule: GuardResult["findings"][number]["rule"]) => ({
    level,
    rule,
    shelf: "s",
    query: level === "block" ? null : "q",
    message: `a ${level}.`,
  });
  const result = (findings: GuardResult["findings"]): GuardResult => ({
    version: 1,
    at: "",
    ms: 7,
    slug: "x",
    shelfId: "s",
    liveChangeId: null,
    questionsSha256: "",
    guardQueriesSha256: "",
    compared: { golden: 2, guardQueries: 3 },
    incoming: [],
    findings,
    blocks: findings.filter((f) => f.level === "block").length,
    warnings: findings.filter((f) => f.level === "warn").length,
    notes: findings.filter((f) => f.level === "note").length,
  });
  const all = [finding("note", "other-shelf-order"), finding("warn", "shelf-top5-moved"), finding("block", "row-count")];
  assert.deepEqual(formatGuard(result(all)), [
    "guard: 1 blocks, 1 warnings, 1 notes (2 golden questions and 3 guard queries compared, 7 ms)",
    "  block row-count [s]: a block.",
    '  warn shelf-top5-moved [s] "q": a warn.',
  ]);
  assert.deepEqual(formatGuard(result([finding("note", "other-shelf-order")])), [
    "guard: 0 blocks, 0 warnings, 1 notes (2 golden questions and 3 guard queries compared, 7 ms)",
    "guard: nothing stands in the way of a promote",
  ]);
});

test("replaySnapshots applies the rules for lists to the first 5 of two saved snapshots", () => {
  const ten = [...FIVE, "f", "g", "h", "i", "j"];
  const ranked = (ids: string[]) => ids.map((id) => ({ id, score: 1 }));
  const item = (query: string, shelf: string, change: Partial<Record<keyof QueryLists, string[]>> = {}): SnapshotItem => ({
    query,
    shelf,
    vector: ranked(change.vector ?? ten),
    hybrid: ranked(change.hybrid ?? ten),
    fts: change.fts ?? ten,
  });
  const tail = ["a", "b", "c", "d", "e", "j", "i", "h", "g", "f"];
  const before = [
    item("moved", "product"),
    item("moved", "product"),
    item("tail only", "product", {}),
    item("lost", "ai"),
    item("order", "ai"),
    item("text search order", "ai"),
    item("text search tail", "ai"),
    item("vector", "ai"),
    item("only before", "ai"),
  ];
  const changed = { hybrid: ["a", "b", "x", "y", "z", "c", "d", "e"] };
  const now = [
    item("moved", "product", changed),
    item("moved", "product", changed),
    item("tail only", "product", { hybrid: tail, vector: tail, fts: tail }),
    item("lost", "ai", { hybrid: ["a", "b", "c", "d", "f", "e"] }),
    item("order", "ai", { hybrid: ["a", "c", "b", "d", "e"] }),
    item("text search order", "ai", { fts: ["b", "a", "c", "d", "e"] }),
    item("text search tail", "ai", { fts: tail }),
    item("vector", "ai", { vector: ["b", "a", "c", "d", "e"] }),
    item("only after", "ai", { vector: [], hybrid: [], fts: [] }),
  ];
  assert.deepEqual(
    replaySnapshots(before, now, "product").map((f) => [f.level, f.rule, f.shelf, f.query]),
    [
      ["warn", "shelf-top5-moved", "product", "moved"],
      ["warn", "other-shelf-top5-moved", "ai", "lost"],
      ["note", "other-shelf-order", "ai", "order"],
      ["note", "other-shelf-order", "ai", "text search order"],
      ["block", "vector-changed", "ai", "vector"],
    ],
  );
});
