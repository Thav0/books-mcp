// Reads an EPUB and writes Markdown with no outside program, because not every machine has pandoc.
import { posix } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import AdmZip from "adm-zip";
import type TurndownService from "turndown";
import { promoteHeadings } from "../ingest/epub-to-md.ts";
import { ConverterFailed, type Converter, type ConvertInput } from "./types.ts";

// A page that is only a list of the book: its words are chapter titles and page numbers, not text to search.
const LISTS = ["toc", "index", "loi", "lot"];
const VOID_TAGS = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"];
// The elements that can hold a list of the book inside a page that also holds its text.
const CONTAINERS = ["NAV", "SECTION", "DIV", "ASIDE", "OL", "UL", "DL", "TABLE"];
const SELF_CLOSED = /<([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/>/g;
const CDATA = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const TAG_PREFIX = /<(\/?)[A-Za-z_][\w.-]*:/g;

type Item = { href: string; file: string; type: string; properties: string[] };
type Pointer = { types: string[]; file: string; fragment: string };
type TocEntry = { file: string; label: string; depth: number };

// The two heavy libraries are loaded when the first book is read, so a command that converts nothing does
// not wait for them.
let parseHTML: typeof import("linkedom").parseHTML;
let markdownRules: TurndownService | undefined;

async function loadLibraries(): Promise<void> {
  if (markdownRules) return;
  ({ parseHTML } = await import("linkedom"));
  markdownRules = rulesOf((await import("turndown")).default);
}

function rulesOf(Turndown: typeof TurndownService): TurndownService {
  const rules = new Turndown({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
  });

  // A line break inside a title would leave half of it outside the heading.
  rules.addRule("heading", {
    filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
    replacement: (content, node) => {
      const title = content.replace(/\s+/g, " ").trim();
      return title ? `\n\n${"#".repeat(Number(node.nodeName[1]))} ${title}\n\n` : "\n\n";
    },
  });

  // Turndown has no table rule, so it would put every cell in a paragraph of its own.
  rules.addRule("cell", {
    filter: ["th", "td"],
    replacement: (content, node) => {
      const text = content.replace(/\s*\n\s*/g, " ").trim();
      return (node as { previousElementSibling?: unknown }).previousElementSibling ? ` | ${text}` : text;
    },
  });
  rules.addRule("rows", {
    filter: ["tr", "thead", "tbody", "tfoot"],
    replacement: (content) => `\n${content.trim()}\n`,
  });

  // Turndown fences a <pre> only when it starts with a <code>, and many technical books have a bare <pre>.
  rules.addRule("bare-pre", {
    filter: (node) => node.nodeName === "PRE" && node.firstChild?.nodeName !== "CODE",
    replacement: (_, node) => {
      const code = (node.textContent ?? "").replace(/^\n+|\n+$/g, "");
      const fence = code.includes("```") ? "~~~" : "```";
      return `\n\n${fence}\n${code}\n${fence}\n\n`;
    },
  });
  return rules;
}

// XML lets any element close itself, but an HTML parser reads "<a/>" as an opening tag that swallows what
// comes after it.
function closeTags(xml: string): string {
  return xml.replace(SELF_CLOSED, (whole, tag: string, attributes: string) =>
    VOID_TAGS.includes(tag.toLowerCase()) ? whole : `<${tag}${attributes}></${tag}>`,
  );
}

// For the files that describe the book, never for its pages: an HTML parser reads a CDATA section as a
// comment, and to it "opf:item" is another element than "item".
function parseXml(xml: string) {
  const plain = xml
    .replace(CDATA, (_, text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"))
    .replace(TAG_PREFIX, "<$1");
  return parseHTML(closeTags(plain)).document;
}

function typesOf(element: { getAttribute: (name: string) => string | null } | null): string[] {
  return (element?.getAttribute("epub:type") ?? "").split(/\s+/);
}

// An href is written from the folder of the file that holds it. Zip entry names always use "/".
function resolveHref(from: string, href: string): { file: string; fragment: string } {
  const [target = "", fragment = ""] = href.split("#");
  let decoded = target;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    // A lone "%" is part of the name.
  }
  return { file: posix.join(posix.dirname(from), decoded), fragment };
}

function readText(zip: AdmZip, name: string): string | null {
  const entry = zip.getEntry(name);
  if (!entry) return null;
  try {
    return entry.getData().toString("utf8");
  } catch {
    throw new ConverterFailed(`this EPUB is damaged: ${name} cannot be unpacked`);
  }
}

function openArchive(file: string): AdmZip {
  try {
    return new AdmZip(file);
  } catch {
    // The words of the library can name the file on this machine, so they are not passed on.
    throw new ConverterFailed("this file cannot be opened as an EPUB archive");
  }
}

// DRM encrypts the pages of the book. An encryption file that names only fonts leaves the text readable.
function refuseDrm(zip: AdmZip, pages: Item[]): void {
  const encryption = readText(zip, "META-INF/encryption.xml");
  if (encryption === null) return;
  const files = new Set(pages.map((page) => page.file));
  // These names are written from the root of the archive.
  for (const [, uri] of encryption.matchAll(/CipherReference\s[^>]*?URI\s*=\s*["']([^"']*)["']/g)) {
    if (files.has(resolveHref("container", uri!).file)) {
      throw new ConverterFailed("this EPUB is protected by DRM, so its text cannot be read");
    }
  }
}

function readPackage(zip: AdmZip): { manifest: Item[]; spine: Item[]; guide: Pointer[] } {
  const container = readText(zip, "META-INF/container.xml");
  if (container === null) {
    throw new ConverterFailed("this EPUB has no META-INF/container.xml, so its package file cannot be found");
  }
  const opfFile = parseXml(container).querySelector("rootfile")?.getAttribute("full-path") ?? "";
  const opf = readText(zip, opfFile);
  if (opf === null) throw new ConverterFailed("this EPUB has no package file");
  const document = parseXml(opf);

  const byId = new Map<string, Item>();
  for (const element of document.querySelectorAll("item")) {
    const href = element.getAttribute("href") ?? "";
    byId.set(element.getAttribute("id") ?? "", {
      href,
      file: resolveHref(opfFile, href).file,
      type: element.getAttribute("media-type") ?? "",
      properties: (element.getAttribute("properties") ?? "").split(/\s+/),
    });
  }

  const idrefs = [...document.querySelectorAll("itemref")].map((element) => element.getAttribute("idref") ?? "");
  if (idrefs.length === 0) throw new ConverterFailed("the reading order of this EPUB is empty");
  const spine = idrefs.map((idref) => {
    const item = byId.get(idref);
    if (!item) throw new ConverterFailed(`the reading order of this EPUB names "${idref}", which its package does not list`);
    return item;
  });
  refuseDrm(zip, spine);
  for (const item of spine) {
    if (!zip.getEntry(item.file)) {
      throw new ConverterFailed(`this EPUB lists ${item.href} in its reading order, but the archive does not hold it`);
    }
  }

  const guide = [...document.querySelectorAll("reference")].map((element) => ({
    types: (element.getAttribute("type") ?? "").split(/\s+/),
    ...resolveHref(opfFile, element.getAttribute("href") ?? ""),
  }));
  return { manifest: [...byId.values()], spine, guide };
}

// The navigation document of EPUB 3: its table of contents and its landmarks.
function readNav(zip: AdmZip, nav: Item | undefined): { toc: TocEntry[]; landmarks: Pointer[] } {
  const toc: TocEntry[] = [];
  const landmarks: Pointer[] = [];
  const text = nav && readText(zip, nav.file);
  if (!nav || !text) return { toc, landmarks };

  for (const menu of parseXml(text).querySelectorAll("nav")) {
    for (const link of menu.querySelectorAll("a")) {
      const { file, fragment } = resolveHref(nav.file, link.getAttribute("href") ?? "");
      if (typesOf(menu).includes("landmarks")) landmarks.push({ types: typesOf(link), file, fragment });
      if (!typesOf(menu).includes("toc") || fragment) continue;
      let depth = 0;
      for (let up = link.parentElement; up && up !== menu; up = up.parentElement) if (up.tagName === "OL") depth++;
      toc.push({ file, label: link.textContent ?? "", depth });
    }
  }
  return { toc, landmarks };
}

// The table of contents of EPUB 2.
function readNcx(zip: AdmZip, ncx: Item | undefined): TocEntry[] {
  const text = ncx && readText(zip, ncx.file);
  if (!ncx || !text) return [];

  const toc: TocEntry[] = [];
  for (const point of parseXml(text).querySelectorAll("navpoint")) {
    // The first label and the first content in a point are its own: the points under it come later.
    const { file, fragment } = resolveHref(ncx.file, point.querySelector("content")?.getAttribute("src") ?? "");
    if (fragment) continue;
    let depth = 1;
    for (let up = point.parentElement; up; up = up.parentElement) if (up.tagName === "NAVPOINT") depth++;
    toc.push({ file, label: point.querySelector("navlabel text")?.textContent ?? "", depth });
  }
  return toc;
}

// A heading line for each file of the contents: its first entry gives the words, and its depth the level.
function headingsByFile(toc: TocEntry[]): Map<string, string> {
  const headings = new Map<string, string>();
  for (const { file, label, depth } of toc) {
    const title = label.replace(/\s+/g, " ").trim();
    if (title && !headings.has(file)) headings.set(file, `${"#".repeat(Math.max(1, Math.min(depth, 3)))} ${title}`);
  }
  return headings;
}

// The Markdown of one content file, or null when the file is a list of the book. Each place is the id of a
// spot in this file that the landmarks or the guide name as a list.
function pageMarkdown(html: string, heading: string | undefined, places: string[]): string | null {
  const document = parseHTML(promoteHeadings(closeTags(html))).document;
  // A file with no markup at all has no root, and asking it for a body throws.
  if (!document.documentElement) return "";
  const { body } = document;
  // A book in one file must keep its text, so a place costs the whole page only when it is the body. This
  // comes first, so that a list which is removed here does not mark the page below.
  for (const place of places) {
    const element = [body, ...body.querySelectorAll("[id]")].find((found) => found.getAttribute("id") === place);
    if (element === body) return null;
    if (element && CONTAINERS.includes(element.tagName)) element.remove();
  }
  // A body that says it is a list is one. Of the sections and navs only the first counts, so a chapter with a
  // small contents list of its own stays. A first one that is marked goes alone, so a book in one file keeps
  // its text, and a page that held nothing else but a title is dropped.
  const isList = (types: string[]) => types.includes("toc") || types.includes("index");
  if (isList(typesOf(body))) return null;
  const first = body.querySelector("section, nav");
  if (first && isList(typesOf(first))) {
    first.remove();
    const letters = (text: string | null) => (text ?? "").replace(/\s+/g, "").length;
    const inTitles = [...body.querySelectorAll("h1, h2, h3, h4, h5, h6")].reduce(
      (sum, title) => sum + letters(title.textContent),
      0,
    );
    if (letters(body.textContent) === inTitles) return null;
  }

  for (const element of body.querySelectorAll("script, style, img, svg, nav")) element.remove();
  const titled = [...body.querySelectorAll("h1, h2, h3, h4, h5, h6")].some((element) => element.textContent?.trim());
  const text = markdownRules!.turndown(body);
  return heading && !titled ? `${heading}\n\n${text}` : text;
}

function cleanMarkdown(markdown: string): string {
  return markdown
    .replace(/^!\[[^\]]*\]\([^)]*\)\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .concat("\n");
}

async function convert(input: ConvertInput): Promise<string> {
  await loadLibraries();
  const zip = openArchive(input.file);
  const { manifest, spine, guide } = readPackage(zip);
  const nav = manifest.find((item) => item.properties.includes("nav"));
  const { toc, landmarks } = readNav(zip, nav);
  const ncx = manifest.find((item) => item.type === "application/x-dtbncx+xml");
  const headings = headingsByFile(toc.length ? toc : readNcx(zip, ncx));
  const pointers = [...landmarks, ...guide].filter((to) => to.types.some((type) => LISTS.includes(type)));
  // A pointer with no fragment names the whole file.
  const lists = new Set(pointers.filter((to) => !to.fragment).map((to) => to.file));
  if (nav) lists.add(nav.file);

  const parts: string[] = [];
  for (const [at, item] of spine.entries()) {
    // The work on one file never yields, so a cancel can only arrive between two files.
    await nextTurn();
    input.signal.throwIfAborted();
    if (!lists.has(item.file)) {
      const places = pointers.filter((to) => to.file === item.file).map((to) => to.fragment);
      const markdown = pageMarkdown(readText(zip, item.file)!, headings.get(item.file), places);
      if (markdown !== null) parts.push(markdown);
    }
    input.report({ done: at + 1, total: spine.length, unit: "files" });
  }
  return cleanMarkdown(parts.join("\n\n"));
}

export const epubConverter: Converter = {
  id: "epub",
  label: "EPUB, built in",
  types: ["epub"],
  external: false,
  available: async () => ({ ok: true, version: null }),
  convert,
};
