// The Word converter: what stays of the structure of a document, what is dropped and how it fails.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import AdmZip from "adm-zip";
import { docxConverter } from "../src/convert/docx.ts";
import { structureOf } from "../src/convert/structure.ts";
import { type ConvertInput, ConverterFailed } from "../src/convert/types.ts";
import { type DocxBlock, makeDocx } from "./fixtures/docx.ts";
import { makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
after(() => library.remove());

function input(name: string, bytes: Buffer): ConvertInput {
  const file = join(library.dir, name);
  writeFileSync(file, bytes);
  return { file, type: "docx", title: "Given title", workDir: library.dir, signal: new AbortController().signal, report: () => {} };
}

const convert = (name: string, blocks: DocxBlock[]): Promise<string> => docxConverter.convert(input(name, makeDocx(blocks)));

const failsWith = (message: string) => (error: unknown) => error instanceof ConverterFailed && error.message === message;

test("the headings keep their levels, a list item is a '- ' line and a table row is one line", async () => {
  const markdown = await convert("full.docx", [
    { kind: "heading", level: 0, text: "The Harbour Book" },
    { kind: "heading", level: 1, text: "Ropes" },
    { kind: "heading", level: 2, text: "Knots" },
    { kind: "paragraph", text: "A rope is kept ", bold: "dry and coiled" },
    { kind: "item", text: "bowline" },
    { kind: "item", text: "reef knot" },
    { kind: "heading", level: 2, text: "Care" },
    { kind: "heading", level: 1, text: "Lamps" },
    { kind: "heading", level: 2, text: "Wicks" },
    { kind: "row", cells: ["Port", "Depth", "Light"] },
    { kind: "row", cells: ["Oslo", "", "green"] },
  ]);
  const lines = markdown.split("\n");
  assert.deepEqual(structureOf(markdown).headings, { "1": 3, "2": 3 });
  assert.equal(lines[0], "# The Harbour Book");
  assert.ok(lines.includes("A rope is kept **dry and coiled**"));
  assert.deepEqual(lines.filter((line) => line.startsWith("- ")).map((line) => line.slice(2).trim()), ["bowline", "reef knot"]);
  assert.deepEqual(lines.filter((line) => line.includes(" | ")), ["Port | Depth | Light", "Oslo |  | green"]);
  assert.ok(markdown.endsWith("green\n") && !markdown.includes("\n\n\n"));
});

test("Heading 1 to Heading 6 keep their level", async () => {
  const levels = [1, 2, 3, 4, 5, 6] as const;
  const markdown = await convert("levels.docx", levels.map((level) => ({ kind: "heading", level, text: `Level ${level}` })));
  assert.equal(markdown, `${levels.map((level) => `${"#".repeat(level)} Level ${level}`).join("\n\n")}\n`);
});

test("an image gives no image line and no data: text", async () => {
  const markdown = await convert("image.docx", [{ kind: "paragraph", text: "The light stands here." }, { kind: "image" }]);
  assert.equal(markdown, "The light stands here.\n");
});

test("a link that held a picture or a data: address keeps only its words", async () => {
  const markdown = await convert("links.docx", [
    { kind: "paragraph", text: "Three links follow." },
    { kind: "link", to: "https://example.invalid/logo", text: null },
    { kind: "link", to: "data:text/plain,hidden", text: "the note" },
    { kind: "link", to: "https://example.invalid/tides", text: "the tides" },
  ]);
  assert.equal(markdown, "Three links follow.\n\nthe note\n\n[the tides](https://example.invalid/tides)\n");
});

test("a Word file with no text fails with a plain sentence", async () => {
  for (const [name, blocks] of [["empty.docx", []], ["picture.docx", [{ kind: "image" }]]] as [string, DocxBlock[]][]) {
    await assert.rejects(convert(name, blocks), failsWith("this Word file has no text"), name);
  }
});

test("a file that is not a Word file fails with a plain sentence that names no path", async () => {
  const zip = new AdmZip();
  zip.addFile("notes.txt", Buffer.from("Only a note."));
  const files: [string, Buffer][] = [["text.docx", Buffer.from("Only a note.")], ["other-zip.docx", zip.toBuffer()]];
  for (const [name, bytes] of files) {
    await assert.rejects(docxConverter.convert(input(name, bytes)), failsWith("this Word file cannot be read"), name);
  }
});
