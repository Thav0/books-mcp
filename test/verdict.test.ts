// The verdict of a golden question that missed: each of the three, on lists made by hand.
import assert from "node:assert/strict";
import { test } from "node:test";
import { verdictOf } from "../src/quality/verdict.ts";

const golden = { question: "Which knot holds a ferry?", book: "harbour", heading: "Ropes" };
const from = (book: string, count: number) => Array.from({ length: count }, () => ({ book, headings: ["Lamps"] }));

test("a list with a hit of the expected source has a wrong label", () => {
  assert.equal(verdictOf(golden, [...from("valley", 4), ...from("harbour", 1)], 5), "wrong label");
  assert.equal(verdictOf(golden, from("harbour", 1), 5), "wrong label");
});

test("a full list of one other source is crowded out", () => {
  assert.equal(verdictOf(golden, from("valley", 5), 5), "crowded out");
  assert.equal(verdictOf(golden, from("valley", 3), 3), "crowded out");
});

test("everything else is a real miss", () => {
  assert.equal(verdictOf(golden, from("valley", 4), 5), "real miss");
  assert.equal(verdictOf(golden, [...from("valley", 4), ...from("summit", 1)], 5), "real miss");
  assert.equal(verdictOf(golden, [], 5), "real miss");
});

test("wrong label wins over crowded out", () => {
  assert.equal(verdictOf(golden, from("harbour", 5), 5), "wrong label");
});
