// The first stage: what kind of file was dropped, a copy of it, and the catalog row to be.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import AdmZip from "adm-zip";
import { PDF_UNREADABLE, pdfFacts } from "../convert/pdf.ts";
import type { SourceType } from "../convert/types.ts";
import { checkArchive, checkFileSize, checkName, IntakeRefused } from "../guard/intake.ts";
import { writeFileAtomic } from "./files.ts";
import type { SourceFile, Stage } from "./types.ts";

export type { SourceType };

export const EXTENSIONS: Record<SourceType, string> = {
  epub: "epub",
  pdf: "pdf",
  docx: "docx",
  html: "html",
  markdown: "md",
  srt: "srt",
  vtt: "vtt",
};

export type Detected = {
  type: SourceType;
  ext: string;
  bytes: number;
  sha256: string;
  archive?: { entries: number; unpackedBytes: number };
  pdf?: { pages: number; pagesWithText: number } | null; // null when this machine cannot count the pages
};

const UNREADABLE =
  "this file cannot be read: a source is an EPUB, a PDF, a Word document (DOCX), a web page (HTML), a Markdown text, or SRT or VTT subtitles";

const EPUB_MIMETYPE = "application/epub+zip";

// This runs before the checks on the archive, so it unpacks a few bytes of one entry and no more.
function holdsEpubMimetype(entry: AdmZip.IZipEntry): boolean {
  const packed = entry.getCompressedData();
  const text = entry.header.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: 64 });
  return text.length <= 64 && text.toString("utf8").trim() === EPUB_MIMETYPE;
}

function zipType(data: Buffer): SourceType | null {
  try {
    const zip = new AdmZip(data);
    const mimetype = zip.getEntry("mimetype");
    if (mimetype && holdsEpubMimetype(mimetype)) return "epub";
    return zip.getEntry("[Content_Types].xml") && zip.getEntry("word/document.xml") ? "docx" : null;
  } catch {
    // A damaged zip is neither, and the caller says which types it reads.
    return null;
  }
}

// A page may open with an XML line and comments. They are skipped one by one, because a single pattern for
// them takes very long on a text with many comments.
function isHtml(text: string): boolean {
  let rest = text;
  for (;;) {
    rest = rest.trimStart();
    const end = rest.startsWith("<!--") ? "-->" : rest.startsWith("<?xml") ? "?>" : null;
    if (!end) return /^<(?:!doctype\s+html|html)(?![\w-])/i.test(rest);
    const at = rest.indexOf(end, 2);
    if (at < 0) return false;
    rest = rest.slice(at + end.length);
  }
}

// Null for a file that is no text: one with a NUL byte, or with bytes that are not UTF-8.
function textOf(data: Buffer): string | null {
  if (data.includes(0)) return null;
  try {
    // The decoder also drops a byte order mark, so the first line of the text is the real one.
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

// The content decides and never the name, because a file can have any name.
export function detectType(data: Buffer): SourceType | null {
  // A PDF starts with its mark. Readers also take one with up to 1,024 other bytes in front of the mark, and
  // that is accepted here only for a file that is no text, so a text that quotes the mark stays a text.
  const mark = data.subarray(0, 1024).indexOf("%PDF-");
  if (mark === 0) return "pdf";
  if (data.subarray(0, 4).toString("latin1") === "PK\x03\x04") return zipType(data);
  const decoded = textOf(data);
  if (decoded === null) return mark > 0 ? "pdf" : null;
  const text = decoded.trimStart();
  if (/^WEBVTT(?:[ \t\r\n]|$)/.test(text)) return "vtt";
  const [first = "", second = ""] = text.split("\n", 2);
  if (/^\d+\s*$/.test(first) && second.includes("-->")) return "srt";
  return isHtml(text) ? "html" : "markdown";
}

export function readDetected(dir: string): Detected | undefined {
  const file = join(dir, "detect.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Detected) : undefined;
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

async function factsOfPdf(data: Buffer): Promise<Detected["pdf"]> {
  try {
    return await pdfFacts(data);
  } catch (error) {
    // A file that no reader can open is refused here, before anything is kept of it.
    if ((error as Error).message === PDF_UNREADABLE) throw new IntakeRefused(PDF_UNREADABLE);
    // Any other failure means that this machine has no build of the reader, so the job goes on.
    return null;
  }
}

// Everything that is read off a dropped file before anything of it is kept. It throws what stops the file, so
// an import and the look at an upload stop with the same sentence. `onData` gets the bytes that were read.
export async function inspectFile(file: string, originName: string, onData: (data: Buffer) => void = () => {}): Promise<Detected> {
  // Asked first, so a file that is too large is never read into memory.
  checkFileSize((await stat(file)).size);
  const data = await readFile(file);
  const type = detectType(data);
  checkName(originName, type);
  if (!type) throw new Error(UNREADABLE);
  const archive = type === "epub" || type === "docx" ? await checkArchive(data) : undefined;
  const pdf = type === "pdf" ? await factsOfPdf(data) : undefined;
  const ext = EXTENSIONS[type];
  const sha256 = createHash("sha256").update(data).digest("hex");
  onData(data);
  return { type, ext, bytes: data.length, sha256, ...(archive && { archive }), ...(pdf !== undefined && { pdf }) };
}

export const detectStage: Stage = {
  name: "detect",
  outputs(ctx) {
    // The name of the copy depends on the type, which is known only after this stage ran.
    const detected = readDetected(ctx.dir);
    const copy = detected ? [join(ctx.dir, `original.${detected.ext}`)] : [];
    return [...copy, join(ctx.dir, "source.json"), join(ctx.dir, "detect.json")];
  },
  async run(ctx) {
    let data!: Buffer;
    const detected = await inspectFile(ctx.input, ctx.job.originName, (read) => (data = read));
    const source: SourceFile = {
      source: ctx.job.source,
      shelf: ctx.job.shelf,
      jobId: ctx.job.id,
      originName: ctx.job.originName,
      originSha256: detected.sha256,
      settings: ctx.settings,
    };
    await writeFileAtomic(join(ctx.dir, `original.${detected.ext}`), data);
    await writeFileAtomic(join(ctx.dir, "source.json"), json(source));
    // Written last: when it exists, the two files above exist too.
    await writeFileAtomic(join(ctx.dir, "detect.json"), json(detected));
  },
};
