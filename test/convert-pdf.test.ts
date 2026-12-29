// The two PDF readers that run inside Node, on small PDF files with invented text that are written here.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { cleanPdfMarkdown, headingsFromBookmarks, liteparseConverter, pdfFacts, pdfInspectorConverter } from "../src/convert/pdf.ts";
import { structureOf } from "../src/convert/structure.ts";
import { ConverterFailed, type Converter, type ConvertInput, type ConvertProgress } from "../src/convert/types.ts";
import { makeTempLibrary } from "./fixtures/library.ts";
import { makePdf, type PdfSection, SAMPLE } from "./fixtures/pdf.ts";

const folder = await makeTempLibrary();
after(() => folder.remove());

const BOTH = [liteparseConverter, pdfInspectorConverter];
const NO_TEXT = "this PDF has no text layer: its pages are images, and reading them needs OCR";
const UNREADABLE = "this PDF cannot be read";

let files = 0;
function write(bytes: Uint8Array, name = `file-${++files}.pdf`): string {
  const file = join(folder.dir, name);
  writeFileSync(file, bytes);
  return file;
}

function inputFor(file: string, extra: Partial<ConvertInput> = {}): ConvertInput {
  return {
    file,
    type: "pdf",
    title: "Tide Tables",
    workDir: join(folder.dir, "work"),
    signal: new AbortController().signal,
    report: () => {},
    ...extra,
  };
}

const convert = (converter: Converter, bytes: Uint8Array) => converter.convert(inputFor(write(bytes)));

const failsWith = (message: string) => (error: unknown) => {
  assert.ok(error instanceof ConverterFailed);
  assert.equal(error.message, message);
  return true;
};

const blocks = SAMPLE.map((section) => `${"#".repeat(section.level)} ${section.title}\n\n${section.paragraphs[0]}`);
const EXPECTED = `${blocks.join("\n\n")}\n`;
const everyPage = SAMPLE.map((_, i) => i);

test("the converters say who they are and that they run here", async () => {
  const facts = BOTH.map(({ id, label, types, external }) => ({ id, label, types, external }));
  assert.deepEqual(facts, [
    { id: "liteparse", label: "PDF, built in, chapter paths from the bookmarks", types: ["pdf"], external: false },
    { id: "pdf-inspector", label: "PDF, built in, headings from font sizes", types: ["pdf"], external: false },
  ]);
  for (const converter of BOTH) assert.deepEqual(await converter.available(), { ok: true, version: null });
});

test("the sample with bookmarks gives 2 headings of level 1 and 3 of level 2, each with its paragraph", async () => {
  const markdown = await convert(liteparseConverter, makePdf(SAMPLE));
  assert.equal(markdown, EXPECTED);
  assert.deepEqual(structureOf(markdown).headings, { 1: 2, 2: 3 });
});

test("the levels of the bookmarks win over the font sizes", async () => {
  // Each level 1 title is small and each level 2 title is large.
  const bytes = makePdf(SAMPLE, { titleSizes: [16, 24, 24, 16, 24] });
  assert.equal(await convert(liteparseConverter, bytes), EXPECTED);
  // The sizes do disagree with the bookmarks: the reader that goes by size gives other levels.
  assert.deepEqual(structureOf(await convert(pdfInspectorConverter, bytes)).headings, { 1: 3, 2: 2 });
});

test("a bookmark replaces the level that the library gave its line, and stops at level 6", () => {
  const pages = ["### Tide Tables\n\nText.", "# Lamp Room\nMore text."];
  const marked = headingsFromBookmarks(pages, [
    { level: 1, title: "Tide Tables", pageIndex: 0 },
    { level: 8, title: "Lamp Room", pageIndex: 1 },
  ]);
  assert.equal(cleanPdfMarkdown(marked.join("\n\n")), "# Tide Tables\n\nText.\n\n###### Lamp Room\n\nMore text.\n");
});

test("with bookmarks, a heading of the library that no bookmark names becomes a plain line", () => {
  const marked = headingsFromBookmarks(["# Running head\n\nLamp Room\n\n```\n# a comment\n```"], [
    { level: 2, title: "Lamp Room", pageIndex: 0 },
  ]);
  assert.equal(cleanPdfMarkdown(marked[0]!), "Running head\n\n## Lamp Room\n\n```\n# a comment\n```\n");
});

test("a title matches its line with no care for case, spacing and punctuation at the ends", () => {
  const marked = headingsFromBookmarks(["Text.\n**The   LAMP room:**\nMore."], [
    { level: 1, title: " the lamp  room.", pageIndex: 0 },
  ]);
  assert.equal(cleanPdfMarkdown(marked[0]!), "Text.\n\n# **The   LAMP room:**\n\nMore.\n");
});

test("each bookmark takes the first line not used yet, and never a line of code", () => {
  const page = "```\nLamps\n```\n\nLamps\n\nText.\n\nLamps";
  const marked = headingsFromBookmarks([page], [
    { level: 1, title: "Lamps", pageIndex: 0 },
    { level: 2, title: "Lamps", pageIndex: 0 },
  ]);
  assert.equal(cleanPdfMarkdown(marked[0]!), "```\nLamps\n```\n\n# Lamps\n\nText.\n\n## Lamps\n");
});

test("a bookmark whose title is not on its page gets a heading at the top of that page", async () => {
  const titles = SAMPLE.map((section, i) => (i === 1 ? "Ebb and flow" : section.title));
  const markdown = await convert(liteparseConverter, makePdf(SAMPLE, { bookmarkTitles: titles }));
  assert.ok(markdown.includes(`${SAMPLE[0]!.paragraphs[0]}\n\n## Ebb and flow\n\nSpring tides\n\nA spring tide`), markdown);
  assert.deepEqual(structureOf(markdown).headings, { 1: 2, 2: 3 });
});

test("headings put at the top of a page keep the order of the bookmarks", () => {
  const marked = headingsFromBookmarks(["Text."], [
    { level: 1, title: "First  part", pageIndex: 0 },
    { level: 2, title: "Second part", pageIndex: 0 },
    { level: 1, title: " ", pageIndex: 0 },
    { level: 1, title: "Past the end", pageIndex: 7 },
  ]);
  assert.deepEqual(marked, ["# First part\n\n## Second part\n\nText."]);
});

test("without bookmarks the headings of the library stay", () => {
  assert.deepEqual(headingsFromBookmarks(["## Lamps\n\nText."], []), ["## Lamps\n\nText."]);
});

test("the sample without bookmarks still gives its 5 headings in both converters", async () => {
  for (const converter of BOTH) {
    assert.equal(await convert(converter, makePdf(SAMPLE, { bookmarks: false })), EXPECTED, converter.id);
  }
});

test("no page line and no image line are in the Markdown of either converter", async () => {
  // A page whose only paragraph reads as an image line, and one more page after it.
  const marked: PdfSection[] = [
    ...SAMPLE,
    { title: "Marks", level: 1, paragraphs: ["![a lamp](lamp.png)"] },
    { title: "The end", level: 1, paragraphs: ["The last words."] },
  ];
  const results = [
    await convert(liteparseConverter, makePdf(marked, { pictures: true })),
    // The reader that goes by size gives no Markdown as a whole for such pages, and is then read page by page.
    await convert(pdfInspectorConverter, makePdf(marked, { pictures: true })),
  ];
  for (const markdown of results) {
    assert.ok(markdown.includes("The last words."), markdown);
    assert.ok(!/^-----$/m.test(markdown), markdown);
    assert.ok(!markdown.includes("!["), markdown);
    assert.ok(!markdown.includes("\n\n\n"), markdown);
    assert.ok(markdown.endsWith(".\n"), markdown);
  }
});

test("the cleaning drops page lines and image lines, and leaves code as it is", () => {
  const dirty = "\r\n# Lamps\r\n\r\n![](a.png)\r\n  \r\n-----\r\n\r\n![one](b.jpg) ![two](c.jpg)\r\n\r\nText ![kept](d.png).\r\n```\r\n-----\r\n![](e.png)\r\n```\r\n\r\n";
  assert.equal(cleanPdfMarkdown(dirty), "# Lamps\n\nText ![kept](d.png).\n```\n-----\n![](e.png)\n```\n");
});

test("a PDF whose pages hold no text fails with a plain sentence in both converters", async () => {
  for (const bookmarks of [true, false]) {
    const bytes = makePdf(SAMPLE, { bookmarks, blankPages: everyPage });
    for (const converter of BOTH) await assert.rejects(convert(converter, bytes), failsWith(NO_TEXT), converter.id);
  }
});

test("a file that is not a PDF cannot be read, and the message holds no path", async () => {
  const picture = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  for (const bytes of [Buffer.from("only a few invented words"), picture]) {
    for (const converter of BOTH) await assert.rejects(convert(converter, bytes), failsWith(UNREADABLE), converter.id);
    await assert.rejects(pdfFacts(bytes), failsWith(UNREADABLE));
  }
  const missing = inputFor(join(folder.dir, "not-there.pdf"));
  for (const converter of BOTH) await assert.rejects(converter.convert(missing), failsWith(UNREADABLE), converter.id);
});

test("a copy whose name does not end in .pdf is read by its content", async () => {
  const file = write(makePdf(SAMPLE), "copy.bin");
  for (const converter of BOTH) assert.equal(await converter.convert(inputFor(file)), EXPECTED, converter.id);
});

test("a book of more than 1000 pages keeps its last page", async () => {
  const pages: PdfSection[] = Array.from({ length: 1001 }, (_, i) => ({
    title: `Day ${i + 1}`,
    level: 1,
    paragraphs: [i === 1000 ? "The very last line of the ledger." : "One more line."],
  }));
  const markdown = await convert(liteparseConverter, makePdf(pages, { bookmarks: false }));
  assert.ok(markdown.includes("The very last line of the ledger."));
});

test("pdfFacts counts the pages and the pages with text", async () => {
  const facts = (options: Parameters<typeof makePdf>[1]) => pdfFacts(Buffer.from(makePdf(SAMPLE, options)));
  assert.deepEqual(await facts({}), { pages: 5, pagesWithText: 5 });
  assert.deepEqual(await facts({ blankPages: [1, 3] }), { pages: 5, pagesWithText: 3 });
  assert.deepEqual(await facts({ blankPages: everyPage }), { pages: 5, pagesWithText: 0 });
  // Two scanned pages in a book that has a picture on every page.
  assert.deepEqual(await facts({ pictures: true, blankPages: [1, 3] }), { pages: 5, pagesWithText: 3 });
});

test("a conversion reports its pages before and after", async () => {
  const file = write(makePdf(SAMPLE));
  for (const converter of BOTH) {
    const reports: ConvertProgress[] = [];
    await converter.convert(inputFor(file, { report: (progress) => reports.push(progress) }));
    assert.deepEqual(reports, [
      { done: 0, total: null, unit: "pages" },
      { done: 5, total: 5, unit: "pages" },
    ]);
  }
});

test("a cancelled job is not read, and a cancel during the read ends it", async () => {
  const file = write(makePdf(SAMPLE));
  for (const converter of BOTH) {
    let reports = 0;
    const before = inputFor(file, { signal: AbortSignal.abort(), report: () => reports++ });
    await assert.rejects(converter.convert(before), { name: "AbortError" });
    assert.equal(reports, 0, converter.id);

    const controller = new AbortController();
    const during = inputFor(file, {
      signal: controller.signal,
      report: () => {
        reports++;
        controller.abort();
      },
    });
    await assert.rejects(converter.convert(during), { name: "AbortError" });
    assert.equal(reports, 1, converter.id);
  }
});

// A process of its own, for what cannot be seen or changed from inside this one.
const PDF_MODULE = JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "src", "convert", "pdf.ts")).href);
const inItsOwnProcess = (code: string) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code]);
const inputText = (file: string) =>
  `{ file: ${JSON.stringify(file)}, type: "pdf", title: "t", workDir: ".", signal: new AbortController().signal, report: () => {} }`;

test("the built in reader prints nothing", async () => {
  const file = write(makePdf(SAMPLE));
  const { stdout, stderr } = await inItsOwnProcess(
    `const pdf = await import(${PDF_MODULE}); await pdf.liteparseConverter.convert(${inputText(file)});`,
  );
  assert.equal(stdout, "");
  assert.ok(!stderr.includes("[liteparse]"), stderr);
});

test("on a machine with no build of the libraries the file still loads and says so", async () => {
  const file = write(makePdf(SAMPLE));
  const { stdout } = await inItsOwnProcess(`
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "@llamaindex/liteparse" || specifier === "@firecrawl/pdf-inspector") throw new Error("no build");
        return next(specifier, context);
      },
    });
    const pdf = await import(${PDF_MODULE});
    const answers = [await pdf.liteparseConverter.available(), await pdf.pdfInspectorConverter.available()];
    const message = (error) => error.message;
    answers.push(await pdf.liteparseConverter.convert(${inputText(file)}).catch(message));
    answers.push(await pdf.pdfInspectorConverter.convert(${inputText(file)}).catch(message));
    answers.push(await pdf.pdfFacts(Buffer.from("%PDF-1.4")).catch(message));
    console.log(JSON.stringify(answers));
  `);
  const reason = "this machine has no build of this PDF reader";
  const unavailable = { ok: false, reason };
  assert.deepEqual(JSON.parse(stdout), [unavailable, unavailable, reason, reason, reason]);
});
