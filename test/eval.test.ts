// The eval as a function: its metrics, the questions that do not count, the stored runs, the pinned
// baseline and the command that puts them together.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { EvalResult } from "../src/quality/eval.ts";
import type { GoldenQuestion } from "../src/quality/golden.ts";
import { buildFixtureLibrary, makeTempLibrary, PLANNED_MISS } from "./fixtures/library.ts";
import { matchesRecorded } from "./helpers/expected.ts";

const ROOT = resolve(import.meta.dirname, "..");

const library = await makeTempLibrary();
await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { booksOf, readCatalog } = await import("../src/catalog.ts");
const { changeIdOf, openAppDatabase, openDatabase } = await import("../src/db.ts");
const evals = await import("../src/quality/eval.ts");
const { hashOf, readGolden } = await import("../src/quality/golden.ts");
const { searchHybrid } = await import("../src/search.ts");
const { compareRuns, evalCommand, formatEval, listRuns, metricsOf, pinBaseline, readBaseline, readRun } = evals;
const { runEval, storeRun } = evals;

const index = openDatabase({ readOnly: true });
after(async () => {
  index.close();
  await library.remove();
});

test("the fixture finds 11 of 12 in both modes, and the lines of before come first", async () => {
  const questions = readGolden();
  const result = await runEval(index, questions);
  assert.deepEqual(formatEval(result).slice(0, 4), [
    "vector: recall@5 = 11/12 (product 6/6, ai 5/6)",
    "  miss: paraffin canister soot",
    "hybrid: recall@5 = 11/12 (product 6/6, ai 5/6)",
    "  miss: paraffin canister soot",
  ]);
  assert.deepEqual([result.counted, result.notCounted], [12, 0]);
  assert.equal(result.changeId, changeIdOf(index));
  assert.notEqual(result.changeId, "");
  assert.equal(result.questionsSha256, hashOf(questions));
  assert.deepEqual(result.results.map((entry) => entry.position), [...questions.keys()]);

  const catalog = readCatalog(index);
  const first = result.results[0]!;
  const direct = await searchHybrid(index, first.golden.question, 5, booksOf(catalog, first.shelf));
  assert.deepEqual(first.modes.hybrid.top.map((hit) => hit.id), direct.map((hit) => hit.id));
  for (const { golden, shelf, modes } of result.results) {
    for (const { rank, top } of Object.values(modes)) {
      assert.equal(top.length, 5);
      assert.ok(top.every((hit) => booksOf(catalog, shelf).includes(hit.book)));
      if (rank !== null) assert.equal(top[rank - 1]!.book, golden.book);
    }
  }
  for (const mode of evals.EVAL_MODES) {
    const ranksOf = (shelf?: string) =>
      result.results.filter((entry) => !shelf || entry.shelf === shelf).map((entry) => entry.modes[mode].rank);
    assert.deepStrictEqual(result.metrics[mode], {
      all: metricsOf(ranksOf()),
      shelves: { product: metricsOf(ranksOf("product")), ai: metricsOf(ranksOf("ai")) },
    });
  }
});

test("the shelves come in the order in which the questions name them", async () => {
  const result = await runEval(index, readGolden().reverse());
  assert.deepEqual(Object.keys(result.metrics.vector.shelves), ["ai", "product"]);
  assert.match(formatEval(result)[0]!, /\(ai 5\/6, product 6\/6\)$/);
});

test("the search options reach every search", async () => {
  const embedded: string[] = [];
  const { getEmbedder } = await import("../src/embedding.ts");
  await runEval(index, readGolden(), {
    embed: (query) => {
      embedded.push(query);
      return getEmbedder().embedQuery(query);
    },
  });
  assert.equal(embedded.length, 24);
});

test("metricsOf counts first places, places in the top 5 and reciprocal ranks", () => {
  assert.deepEqual(metricsOf([1, 2, null, 4, 1]), { total: 5, hit1: 2, recall5: 4, reciprocalSum: 2.75 });
  assert.deepEqual(metricsOf([]), { total: 0, hit1: 0, recall5: 0, reciprocalSum: 0 });
});

test("the output has the lines of before, then the three numbers and the verdicts", () => {
  const at = (rank: number | null) => ({ rank, top: [], verdict: rank === null ? ("real miss" as const) : null });
  const entry = (position: number, question: string, shelf: string, vector: number | null, hybrid: number | null) => ({
    position,
    golden: { question, book: "harbour" },
    shelf,
    modes: { vector: at(vector), hybrid: at(hybrid) },
  });
  const result: EvalResult = {
    changeId: "",
    questionsSha256: "",
    counted: 3,
    notCounted: 1,
    results: [entry(0, "a", "north", 1, 3), entry(1, "b", "south", null, 1), entry(2, "c", "north", 2, null)],
    metrics: {
      vector: { all: metricsOf([1, null, 2]), shelves: { north: metricsOf([1, 2]), south: metricsOf([null]) } },
      hybrid: { all: metricsOf([3, 1, null]), shelves: { north: metricsOf([3, null]), south: metricsOf([1]) } },
    },
  };
  assert.deepEqual(formatEval(result), [
    "vector: recall@5 = 2/3 (north 2/2, south 0/1)",
    "  miss: b",
    "hybrid: recall@5 = 2/3 (north 1/2, south 1/1)",
    "  miss: c",
    "1 question does not count: its source is not in the library",
    "hit@1 | recall@5 | MRR@5",
    "  vector north: 1/2 | 2/2 | 0.750",
    "  vector south: 0/1 | 0/1 | 0.000",
    "  vector all: 1/3 | 2/3 | 0.500",
    "  hybrid north: 0/2 | 1/2 | 0.167",
    "  hybrid south: 1/1 | 1/1 | 1.000",
    "  hybrid all: 1/3 | 2/3 | 0.444",
    "verdicts",
    "  vector, real miss: b",
    "  hybrid, real miss: c",
  ]);
});

test("no question gives zeros and no verdict", async () => {
  assert.deepEqual(formatEval(await runEval(index, [])), [
    "vector: recall@5 = 0/0 ()",
    "hybrid: recall@5 = 0/0 ()",
    "hit@1 | recall@5 | MRR@5",
    "  vector all: 0/0 | 0/0 | 0.000",
    "  hybrid all: 0/0 | 0/0 | 0.000",
  ]);
});

test("a question whose source is not in the library waits until it is back", async (t) => {
  const file = join(library.dir, "eval", "questions.jsonl");
  const questionFile = readFileSync(file);
  const writer = new DatabaseSync(join(library.dir, "db", "books.sqlite"));
  t.after(() => writer.close());
  const row = writer.prepare("select * from sources where slug = 'ai-engineering'").get()!;
  writer.exec("delete from sources where slug = 'ai-engineering'");

  const without = await runEval(index, readGolden());
  assert.deepEqual([without.counted, without.notCounted], [10, 2]);
  // The hash is over every question that was given, also over those that do not count.
  assert.equal(without.questionsSha256, hashOf(readGolden()));
  assert.ok(without.results.every((entry) => entry.golden.book !== "ai-engineering"));
  assert.equal(without.metrics.vector.all.total, 10);
  assert.deepEqual(Object.keys(without.metrics.hybrid.shelves), ["product", "ai"]);
  assert.ok(formatEval(without).includes("2 questions do not count: their source is not in the library"));

  const columns = Object.keys(row);
  writer
    .prepare(`insert into sources (${columns.join(", ")}) values (${columns.map(() => "?").join(", ")})`)
    .run(...(Object.values(row) as SQLInputValue[]));
  const back = await runEval(index, readGolden());
  assert.deepEqual([back.counted, back.notCounted], [12, 0]);
  assert.ok(!formatEval(back).some((line) => line.includes("count")));
  assert.deepStrictEqual(readFileSync(file), questionFile);

  // The position is the place in the list that was given, also after a question that does not count.
  const one = await runEval(index, [{ question: "soot", book: "no-such-book" }, ...readGolden()]);
  assert.ok(formatEval(one).includes("1 question does not count: its source is not in the library"));
  assert.equal(one.results[0]!.position, 1);
});

test("the planned miss has a wrong label, and the output holds no heading and no id", async () => {
  const result = await runEval(index, readGolden());
  for (const { golden, modes } of result.results) {
    for (const { rank, verdict } of Object.values(modes)) {
      assert.equal(verdict, golden.question === PLANNED_MISS ? "wrong label" : null);
      assert.equal(rank === null, golden.question === PLANNED_MISS);
    }
  }
  const lines = formatEval(result);
  assert.deepEqual(lines.slice(-3), [
    "verdicts",
    "  vector, wrong label: paraffin canister soot",
    "  hybrid, wrong label: paraffin canister soot",
  ]);
  assert.doesNotMatch(lines.join("\n"), /#\d|Avalanche drills|Stove fuel|Summit Diary/);
});

// A run with every part that a column or the stored JSON has to give back.
async function sampleRun(): Promise<EvalResult> {
  const questions: GoldenQuestion[] = [
    ...readGolden(),
    { question: "sluice furrow", book: "inspired", origin: "search" },
    { question: "soot", book: "no-such-book" },
  ];
  return runEval(index, questions);
}

test("a stored run reads back as it was", async (t) => {
  const app = openAppDatabase(join(library.dir, "stored.sqlite"));
  t.after(() => app.close());
  const result = await sampleRun();
  const id = storeRun(app, result, "after import");

  const stored = readRun(app, id)!;
  assert.deepStrictEqual(stored.result, result);
  const { result: _, at, ...rest } = stored;
  assert.deepStrictEqual(rest, {
    id,
    trigger: "after import",
    pinned: false,
    model: "fake-hash",
    dtype: "none",
    packageVersion: "fake-1",
  });
  assert.equal(new Date(at).toISOString(), at);
  assert.equal(readRun(app, id + 1), null);
  assert.equal(app.prepare("select count(*) as n from eval_results").get()!.n, 13 * 2);

  // The second row of this run has the key of the first, so nothing of the run may stay.
  const doubled = { ...result, results: [result.results[0]!, result.results[0]!] };
  assert.throws(() => storeRun(app, doubled, "broken"), /UNIQUE/);
  assert.equal(listRuns(app).length, 1);
  assert.equal(app.prepare("select count(*) as n from eval_results").get()!.n, 13 * 2);
});

test("one run at most is the baseline, and only pinBaseline moves the pin", async (t) => {
  const app = openAppDatabase(join(library.dir, "pinned.sqlite"));
  t.after(() => app.close());
  const result = await sampleRun();
  const first = storeRun(app, result, "one");
  const second = storeRun(app, result, "two");
  assert.equal(readBaseline(app), null);

  pinBaseline(app, first);
  pinBaseline(app, second);
  const third = storeRun(app, result, "three");
  assert.throws(() => pinBaseline(app, third + 1), new RegExp(`there is no eval run ${third + 1}`));

  assert.deepEqual(
    listRuns(app).map(({ id, trigger, pinned }) => [id, trigger, pinned]),
    [
      [third, "three", false],
      [second, "two", true],
      [first, "one", false],
    ],
  );
  assert.ok(listRuns(app).every((run) => !("result" in run)));
  assert.equal(readBaseline(app)!.id, second);
  assert.deepStrictEqual(readBaseline(app)!.result, result);
});

test("compareRuns reports a move out of the top 5 or out of first place, for shared questions", async () => {
  const before = await runEval(index, readGolden());
  const set = (result: EvalResult, at: number, mode: "vector" | "hybrid", rank: number | null) => {
    result.results[at]!.modes[mode].rank = rank;
  };
  set(before, 0, "vector", 1);
  set(before, 1, "hybrid", 1);
  set(before, 2, "vector", 2);
  set(before, 3, "hybrid", null);
  const later = structuredClone(before);
  assert.deepEqual(compareRuns(before, later), { compared: 12, flips: [] });

  set(later, 0, "vector", null);
  set(later, 1, "hybrid", 2);
  set(later, 2, "vector", 3);
  set(later, 3, "hybrid", 4);
  // Three questions that only one run has: another text, another source, and a line that is gone.
  set(later, 5, "vector", null);
  later.results[5]!.golden.question = "reworded";
  set(later, 6, "vector", null);
  later.results[6]!.golden.book = "other";
  later.results.splice(4, 1);

  const { question: q0, book: b0 } = before.results[0]!.golden;
  const { question: q1, book: b1 } = before.results[1]!.golden;
  const { question: q3, book: b3 } = before.results[3]!.golden;
  assert.deepEqual(compareRuns(before, later), {
    compared: 9,
    flips: [
      { question: q0, book: b0, mode: "vector", before: 1, after: null },
      { question: q1, book: b1, mode: "hybrid", before: 1, after: 2 },
      { question: q3, book: b3, mode: "hybrid", before: null, after: 4 },
    ],
  });
});

test("two questions with the same text and source are each compared with their own line", async () => {
  const same = { question: "bisque cone soak", book: "the-ai-playbook" };
  const result = await runEval(index, [{ ...same, heading: "Kiln firing" }, { ...same, heading: "no such heading" }]);
  assert.notEqual(result.results[0]!.modes.vector.rank, result.results[1]!.modes.vector.rank);
  assert.deepEqual(compareRuns(result, structuredClone(result)), { compared: 2, flips: [] });
});

test("an unknown flag is a usage error of one line", async () => {
  const usage = { message: "usage: node src/eval.ts [--pin] [--trigger <text>]" };
  for (const args of [["--nope"], ["extra"], ["--trigger"]]) {
    await assert.rejects(evalCommand(args, () => assert.fail("nothing to print")), usage);
  }
});

describe("node src/eval.ts", () => {
  let home: Awaited<ReturnType<typeof makeTempLibrary>>;
  before(async () => {
    home = await makeTempLibrary();
    await buildFixtureLibrary(home.dir);
  });
  after(() => home?.remove());

  function command(...args: string[]): string {
    const result = spawnSync(process.execPath, [join(ROOT, "src/eval.ts"), ...args], {
      encoding: "utf8",
      env: { ...process.env, BOOKS_MCP_HOME: home.dir, BOOKS_MCP_EMBEDDER: "fake" },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  function runs() {
    const app = openAppDatabase(join(home.dir, "db", "app.sqlite"));
    try {
      return listRuns(app).map(({ id, trigger, pinned }) => ({ id, trigger, pinned }));
    } finally {
      app.close();
    }
  }

  test("runs nothing when it is only imported", () => {
    const script = `await import(${JSON.stringify(pathToFileURL(join(ROOT, "src/eval.ts")).href)})`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, BOOKS_MCP_HOME: home.dir, BOOKS_MCP_EMBEDDER: "fake" },
    });
    assert.deepEqual([result.status, result.stdout], [0, ""], result.stderr);
  });

  test("prints the recorded output, keeps each run and compares with a pinned one", async () => {
    const first = command();
    await matchesRecorded("commands/eval.txt", first);
    const cached = "query vectors: 24 from the cache, 0 embedded\n";
    assert.equal(command(), first.replace(/query vectors: .*\n$/, cached));
    assert.deepEqual(runs().map((run) => run.trigger), ["manual", "manual"]);
    assert.ok(runs().every((run) => !run.pinned));

    const pinned = command("--pin", "--trigger", "guard");
    assert.equal(pinned, first.replace(/query vectors: .*\n$/, `this run is the baseline now\n${cached}`));
    assert.deepEqual(runs()[0], { id: 3, trigger: "guard", pinned: true });

    const same = "against the baseline (run 3): 12 questions compared, 0 changed\n";
    assert.equal(command(), first.replace(/query vectors: .*\n$/, `${same}${cached}`));
    assert.deepEqual(runs().filter((run) => run.pinned).map((run) => run.id), [3]);

    // The same question and source with a heading that no hit has, so it now misses.
    const file = join(home.dir, "eval", "questions.jsonl");
    writeFileSync(file, readFileSync(file, "utf8").replace('"Lighthouse logs"', '"no such heading"'));
    const changed = command();
    assert.ok(
      changed.endsWith(
        [
          "against the baseline (run 3): 12 questions compared, 2 changed",
          "  vector: Who trims lantern wick when foghorn sounds? (1 to miss)",
          "  hybrid: Who trims lantern wick when foghorn sounds? (1 to miss)",
          cached,
        ].join("\n"),
      ),
      changed,
    );
  });
});
