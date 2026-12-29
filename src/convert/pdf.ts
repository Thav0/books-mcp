// Reads a PDF inside Node, with two libraries that come ready built for macOS and Windows, so no Python
// is needed. One takes its chapters from the bookmarks of the PDF, the other one from the font sizes.
import { readFile } from "node:fs/promises";
import { ConverterFailed, type Availability, type ConvertInput, type Converter } from "./types.ts";

export type Bookmark = { level: number; title: string; pageIndex: number };

// The Markdown is empty when no page holds text.
type Reading = { pages: number; markdown: string };

const NO_BUILD = "this machine has no build of this PDF reader";
const NO_TEXT = "this PDF has no text layer: its pages are images, and reading them needs OCR";
export const PDF_UNREADABLE = "this PDF cannot be read";

// Both are loaded only when they are used, so this file still loads on a machine with no build of one.
const liteparse = () => import("@llamaindex/liteparse");
const inspector = () => import("@firecrawl/pdf-inspector");

async function load<T>(library: () => Promise<T>): Promise<T> {
  try {
    return await library();
  } catch {
    throw new ConverterFailed(NO_BUILD);
  }
}

async function availability(library: () => Promise<unknown>): Promise<Availability> {
  try {
    await library();
    return { ok: true, version: null };
  } catch {
    return { ok: false, reason: NO_BUILD };
  }
}

// Every other error becomes one plain sentence, because the words of a library can hold a path.
async function readable<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ConverterFailed) throw error;
    throw new ConverterFailed(PDF_UNREADABLE);
  }
}

const IMAGE_LINE = /^\s*(!\[[^\]]*\]\([^)]*\)\s*)+$/;
const PAGE_LINE = /^\s*-----\s*$/;

// Each line, with a flag for code: a "#" or a "-----" inside a code block is code and stays as it is.
function linesOf(markdown: string): { text: string; code: boolean }[] {
  let fenced = false;
  return markdown.split(/\r?\n/).map((text) => {
    const fence = /^\s*(```|~~~)/.test(text);
    if (fence) fenced = !fenced;
    return { text, code: fenced || fence };
  });
}

export function cleanPdfMarkdown(markdown: string): string {
  const kept = linesOf(markdown)
    .filter(({ text, code }) => code || !(IMAGE_LINE.test(text) || PAGE_LINE.test(text)))
    .map(({ text, code }) => (code || text.trim() ? text : ""));
  return `${kept.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

// What two titles are compared by: case, spacing and the punctuation at both ends do not count.
const comparable = (text: string) =>
  text.toLowerCase().replace(/\s+/g, " ").replace(/^[\p{P} ]+|[\p{P} ]+$/gu, "");

// The bookmarks decide the headings: the marks of the library go, and each bookmark marks its own line.
export function headingsFromBookmarks(pages: string[], outline: Bookmark[]): string[] {
  const bookmarks = outline.filter((bookmark) => comparable(bookmark.title));
  if (bookmarks.length === 0) return pages;
  const sheets = pages.map((page) => ({
    top: [] as string[],
    lines: linesOf(page).map(({ text, code }) => ({ text: code ? text : text.replace(/^#{1,6}\s+/, ""), code, used: false })),
  }));
  for (const { level, title, pageIndex } of bookmarks) {
    const sheet = sheets[pageIndex];
    if (!sheet) continue;
    const marks = "#".repeat(Math.min(level, 6));
    const wanted = comparable(title);
    const line = sheet.lines.find((each) => !each.used && !each.code && comparable(each.text) === wanted);
    if (line) {
      line.used = true;
      // The blank lines make the heading a block of its own, and the cleaning removes the ones too many.
      line.text = `\n${marks} ${line.text.trim()}\n`;
    } else {
      sheet.top.push(`${marks} ${title.replace(/\s+/g, " ").trim()}`);
    }
  }
  return sheets.map(({ top, lines }) => [...top, lines.map((line) => line.text).join("\n")].join("\n\n"));
}

async function readWithLiteparse(data: Buffer): Promise<Reading> {
  const { LiteParse } = await load(liteparse);
  // The library also takes images and office files, and it starts other programs for some of them.
  if (!data.subarray(0, 1024).includes("%PDF-")) throw new ConverterFailed(PDF_UNREADABLE);
  const parser = new LiteParse({
    ocrEnabled: false,
    outputFormat: "markdown",
    imageMode: "off",
    quiet: true,
    // Without this it stops at page 1000 and says nothing.
    maxPages: 100_000,
  });
  // The bytes and not the path: the library refuses a path whose name does not end in ".pdf".
  const result = await parser.parse(data);
  const pages = result.pages.map((page) => cleanPdfMarkdown(page.markdown).trim());
  // The bookmarks of a scanned book must not pass for its text.
  const text = pages.some(Boolean) ? headingsFromBookmarks(pages, result.outline).join("\n\n") : "";
  return { pages: result.totalPages, markdown: cleanPdfMarkdown(text) };
}

async function readWithInspector(data: Buffer): Promise<Reading> {
  const { processPdfAsync, extractPagesMarkdownAsync } = await load(inspector);
  const result = await processPdfAsync(data);
  // A PDF with a picture on every page gets no Markdown as a whole, although its pages hold text. Read
  // page by page, it gives that text.
  const markdown = result.markdown ?? (await extractPagesMarkdownAsync(data)).pages.map((page) => page.markdown).join("\n\n");
  return { pages: result.pageCount, markdown: cleanPdfMarkdown(markdown) };
}

async function convertPdf(input: ConvertInput, read: (data: Buffer) => Promise<Reading>): Promise<string> {
  input.signal.throwIfAborted();
  input.report({ done: 0, total: null, unit: "pages" });
  const { pages, markdown } = await readable(async () => read(await readFile(input.file)));
  input.signal.throwIfAborted();
  if (!markdown.trim()) throw new ConverterFailed(NO_TEXT);
  input.report({ done: pages, total: pages, unit: "pages" });
  return markdown;
}

export const liteparseConverter: Converter = {
  id: "liteparse",
  label: "PDF, built in, chapter paths from the bookmarks",
  types: ["pdf"],
  external: false,
  available: () => availability(liteparse),
  convert: (input) => convertPdf(input, readWithLiteparse),
};

export const pdfInspectorConverter: Converter = {
  id: "pdf-inspector",
  label: "PDF, built in, headings from font sizes",
  types: ["pdf"],
  external: false,
  available: () => availability(inspector),
  convert: (input) => convertPdf(input, readWithInspector),
};

// The two numbers that the detect stage stores. The second one is not taken from the list of pages that
// need OCR: that list names every page of a text PDF that has a picture on each page.
export async function pdfFacts(data: Buffer): Promise<{ pages: number; pagesWithText: number }> {
  return readable(async () => {
    const { extractPagesMarkdownAsync } = await load(inspector);
    const { pages } = await extractPagesMarkdownAsync(data);
    return { pages: pages.length, pagesWithText: pages.filter((page) => page.markdown.trim()).length };
  });
}
