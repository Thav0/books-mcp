// The words that three screens work out from an answer of the server: the last eval and the filter of the
// library page, the days of the activity list, and the sentences of the Connect page.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActivityEntry, CallRow, RunSummary, ShelfView } from "../src/app/contract.ts";
import { clockTime, detailWords, groupByDay } from "../ui/src/activity/group.ts";
import { milliseconds, noPathSentence, programName, toolsSentence } from "../ui/src/connect/words.ts";
import { filterShelves, lastEvalStat } from "../ui/src/library/summary.ts";

// Only the fields that the words read are given.
const run = (id: number, recall5: number, total: number) => ({ id, hybrid: { recall5, total } }) as RunSummary;
const shelf = (id: string, sources: { title: string; slug: string }[]) => ({ id, sources }) as ShelfView;
const entry = (fields: Partial<ActivityEntry>) => fields as ActivityEntry;

test("the last eval says its change against the baseline", () => {
  assert.equal(lastEvalStat(null, null).value, "No eval yet");
  assert.equal(lastEvalStat(run(2, 58, 60), null).value, "58 of 60");
  assert.match(lastEvalStat(run(2, 58, 60), null).note, /No baseline/);
  assert.match(lastEvalStat(run(2, 58, 60), run(2, 58, 60)).note, /is the baseline/);
  assert.deepEqual(lastEvalStat(run(2, 58, 60), run(1, 56, 60)).delta, { dir: "up", text: "+2 against the baseline" });
  assert.deepEqual(lastEvalStat(run(2, 55, 60), run(1, 56, 60)).delta, { dir: "down", text: "-1 against the baseline" });
  assert.deepEqual(lastEvalStat(run(2, 56, 60), run(1, 56, 60)).delta, { dir: "flat", text: "Same as the baseline" });
});

test("two evals with another number of questions are not subtracted", () => {
  assert.deepEqual(lastEvalStat(run(2, 58, 60), run(1, 50, 50)).delta, { dir: "down", text: "The baseline had 50 of 50" });
  assert.deepEqual(lastEvalStat(run(2, 60, 60), run(1, 40, 50)).delta, { dir: "up", text: "The baseline had 40 of 50" });
});

test("the filter matches titles and slugs and hides a shelf with no match", () => {
  const shelves = [
    shelf("a", [
      { title: "Shape Up", slug: "shape-up" },
      { title: "Inspired", slug: "inspired" },
    ]),
    shelf("b", [{ title: "Tides", slug: "harbour-notes" }]),
    shelf("c", []),
  ];
  assert.equal(filterShelves(shelves, "  ").length, 3);
  assert.deepEqual(
    filterShelves(shelves, "SHAPE").map((found) => [found.shelf.id, found.sources.length]),
    [["a", 1]],
  );
  assert.deepEqual(
    filterShelves(shelves, "harbour").map((found) => found.shelf.id),
    ["b"],
  );
  assert.deepEqual(filterShelves(shelves, "nothing"), []);
});

test("the activity is grouped by the day of this machine, newest first", () => {
  const now = new Date(2026, 11, 29, 12, 0);
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).toISOString();
  const days = groupByDay([entry({ at: at(29, 11) }), entry({ at: at(29, 1) }), entry({ at: at(28, 23) }), entry({ at: at(20, 9) }), entry({ at: "" })], now);
  assert.deepEqual(
    days.map((day) => [day.label, day.entries.length]),
    [
      ["Today", 2],
      ["Yesterday", 1],
      ["Sunday, December 20, 2026", 1],
      ["Date not known", 1],
    ],
  );
  assert.equal(clockTime(""), "");
});

test("the short codes of the server become words, and a sentence stays as it is", () => {
  assert.equal(detailWords(entry({ kind: "import", detail: "review" })), "Waits for your review");
  assert.equal(detailWords(entry({ kind: "backup", detail: "migrate" })), "Made before a migrate");
  assert.equal(detailWords(entry({ kind: "eval", detail: "app: 3 of 4 in the first five" })), "app: 3 of 4 in the first five");
  assert.equal(detailWords(entry({ kind: "import", detail: "a state of a later version" })), "a state of a later version");
  assert.equal(detailWords(entry({ kind: "import", detail: null })), null);
});

test("a missing path is only called a missing version when the other system has one", () => {
  assert.match(noPathSentence({ mac: null, windows: null }, "mac"), /no fixed config file path/);
  assert.equal(noPathSentence({ mac: null, windows: "a" }, "mac"), "This program has no version for macOS.");
  assert.equal(noPathSentence({ mac: "a", windows: null }, "windows"), "This program has no version for Windows.");
});

test("the Connect words count the search tools apart", () => {
  assert.equal(toolsSentence([{ name: "search_a_knowledge" }]), "The server offers 1 search tool.");
  assert.equal(
    toolsSentence([{ name: "search_a_knowledge" }, { name: "search_b_knowledge" }, { name: "list_library" }]),
    "The server offers 2 search tools and 1 other tool.",
  );
  assert.equal(milliseconds(37.6), "38 ms");
  assert.equal(programName({ clientName: null } as CallRow), "a program that gave no name");
});
