// The functions that mark the words of a question in a passage. The passage is text from a file that somebody
// else wrote, so it is only cut into pieces and never turned into HTML.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markPieces, questionWords } from "../ui/src/search/marks.ts";

test("the words of a question are those of three letters and more, each once, in any case", () => {
  assert.deepEqual(questionWords("Is the Ebb an EBB of é or café?"), ["the", "ebb", "café"]);
  assert.deepEqual(questionWords("a b of"), []);
});

test("a question holds no character that means something in a pattern", () => {
  assert.deepEqual(questionWords("ebb.* (neap) [a-z]+ tide|sand\\bar"), ["ebb", "neap", "tide", "sand", "bar"]);
});

test("whole words are every second piece, and the pieces join back into the text", () => {
  // "ebbs" and "Webb" hold the word and are not the word.
  const text = "Ebb and ebbs and Webb, then the <b>ebb</b> at the Café.";
  const pieces = markPieces(text, ["ebb", "café"]);
  assert.deepEqual(
    pieces.filter((_, i) => i % 2),
    ["Ebb", "ebb", "Café"],
  );
  assert.equal(pieces.join(""), text);
  assert.deepEqual(markPieces(text, []), [text]);
});
