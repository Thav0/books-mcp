// What an import refuses before it reads a dropped file: a file that is too large, a name that lies about the
// content, and an archive that could unpack to something huge or reach outside its own folder.
import { extname } from "node:path";
import { createInflateRaw } from "node:zlib";
import AdmZip from "adm-zip";
import type { SourceType } from "../convert/types.ts";

export type IntakeLimits = { maxFileBytes: number; maxEntries: number; maxUnpackedBytes: number; maxRatio: number };
export const INTAKE_LIMITS: IntakeLimits = {
  maxFileBytes: 500 * 1024 * 1024,
  maxEntries: 5000,
  maxUnpackedBytes: 1024 ** 3,
  maxRatio: 200,
};

// The message is one plain sentence, because it is what the owner reads when a job fails.
export class IntakeRefused extends Error {}

const refuse = (reason: string): never => {
  throw new IntakeRefused(reason);
};

const number = (value: number) => value.toLocaleString("en-US");

function size(bytes: number, round = Math.round): string {
  if (bytes >= 1024 ** 3 && bytes % 1024 ** 3 === 0) return `${number(bytes / 1024 ** 3)} GB`;
  if (bytes >= 1024 ** 2) return `${number(round(bytes / 1024 ** 2))} MB`;
  return `${number(round(bytes / 1024))} KB`;
}

export function checkFileSize(bytes: number, limits: IntakeLimits = INTAKE_LIMITS): void {
  if (bytes === 0) refuse("this file is empty");
  // Rounded up, so a file just over the limit does not read as the limit itself.
  if (bytes > limits.maxFileBytes) {
    refuse(`this file has ${size(bytes, Math.ceil)}, and the limit is ${size(limits.maxFileBytes)}`);
  }
}

const NAMED = new Map<string, SourceType>([
  ["epub", "epub"],
  ["pdf", "pdf"],
  ["docx", "docx"],
  ["html", "html"],
  ["htm", "html"],
  ["xhtml", "html"],
  ["md", "markdown"],
  ["markdown", "markdown"],
  ["srt", "srt"],
  ["vtt", "vtt"],
]);
const BINARY = new Set<SourceType>(["epub", "pdf", "docx"]);
const CALLED: Record<SourceType, string> = {
  epub: "an EPUB",
  pdf: "a PDF",
  docx: "a Word document",
  html: "a web page",
  markdown: "a Markdown text",
  srt: "SRT subtitles",
  vtt: "VTT subtitles",
};

// The content decides the type, and a name is refused only when it claims something that is not there.
export function checkName(originName: string, type: SourceType | null): void {
  const extension = extname(originName).slice(1);
  const named = NAMED.get(extension.toLowerCase());
  if (!named || named === type) return;
  const starts = `this file is named ".${extension}", and its content is`;
  if (BINARY.has(named)) refuse(`${starts} ${type ? CALLED[type] : `not ${CALLED[named]}`}`);
  if (type && BINARY.has(type)) refuse(`${starts} ${CALLED[type]}`);
}

const DAMAGED = "this archive is damaged";
const STORED = 0;
const DEFLATE = 8;

// adm-zip stops after the number of entries that the end record gives, and other readers take every record
// of the directory. A count that is too low would hide an entry from this check.
function recordsInDirectory(data: Buffer): number {
  const end = data.lastIndexOf("PK\x05\x06", data.length - 22, "latin1");
  let at = data.readUInt32LE(end + 16);
  // The large format keeps the place of the directory in a second end record.
  if (at === 0xffffffff) at = Number(data.readBigUInt64LE(Number(data.readBigUInt64LE(end - 12)) + 48));
  let records = 0;
  while (at + 46 <= data.length && data.readUInt32LE(at) === 0x02014b50) {
    records += 1;
    at += 46 + data.readUInt16LE(at + 28) + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  return records;
}

// Whatever a parser throws on a broken archive, the owner reads the same sentence.
function parsed<T>(read: () => T): T {
  try {
    return read();
  } catch {
    return refuse(DAMAGED);
  }
}

const escapes = (name: string) => /^([/\\]|[A-Za-z]:)/.test(name) || name.split(/[/\\]/).includes("..");

// Each entry has its name twice, and some readers take the one in front of the data.
function localName(data: Buffer, offset: number): string {
  return data.toString("utf8", offset + 30, offset + 30 + data.readUInt16LE(offset + 26));
}

function checkEntry(data: Buffer, entry: AdmZip.IZipEntry): void {
  const { offset, attr, flags, method } = entry.header;
  if (escapes(entry.entryName) || escapes(parsed(() => localName(data, offset)))) {
    refuse("this archive holds a file whose path leaves the archive");
  }
  if (((attr >>> 16) & 0o170000) === 0o120000) refuse("this archive holds a link to another file");
  if (flags & 1) refuse("this archive holds a file with a password");
  if (method !== STORED && method !== DEFLATE) refuse("this archive holds a file packed in a way that cannot be read");
}

// The bytes that really come out of an entry, given to the counter piece by piece and never kept.
async function unpack(packed: Buffer, method: number, count: (bytes: number) => void): Promise<void> {
  if (method === STORED) return count(packed.length);
  const inflate = createInflateRaw();
  inflate.end(packed);
  // A counter that throws leaves the loop, which destroys the stream, so nothing more is unpacked.
  for await (const piece of inflate) count((piece as Buffer).length);
}

// The sizes in the headers can say anything, so every entry is unpacked and counted here. `onUnpacked` hears
// of each piece, which shows how far a refused archive was read.
export async function checkArchive(
  data: Buffer,
  limits: IntakeLimits = INTAKE_LIMITS,
  onUnpacked: (bytes: number) => void = () => {},
): Promise<{ entries: number; unpackedBytes: number }> {
  const entries = parsed(() => {
    const listed = new AdmZip(data).getEntries();
    if (listed.length !== recordsInDirectory(data)) throw new Error("the count of the end record is wrong");
    return listed;
  });
  if (entries.length > limits.maxEntries) {
    refuse(`this archive holds ${number(entries.length)} files, and the limit is ${number(limits.maxEntries)}`);
  }
  // Every header is read before any entry is unpacked, so a cheap refusal comes first.
  for (const entry of entries) checkEntry(data, entry);

  let total = 0;
  for (const entry of entries) {
    let length = 0;
    const count = (bytes: number) => {
      length += bytes;
      total += bytes;
      onUnpacked(bytes);
      if (total > limits.maxUnpackedBytes) refuse(`this archive unpacks to more than ${size(limits.maxUnpackedBytes)}`);
    };
    const packed = parsed(() => entry.getCompressedData());
    try {
      await unpack(packed, entry.header.method, count);
    } catch (error) {
      if (error instanceof IntakeRefused) throw error;
      refuse(DAMAGED);
    }
    if (length !== entry.header.size) refuse("this archive declares a wrong size for a file in it");
  }

  const ratio = total / data.length;
  if (ratio > limits.maxRatio) {
    refuse(
      `this archive is packed ${number(Math.ceil(ratio))} times smaller than its content, and the limit is ${number(limits.maxRatio)}`,
    );
  }
  return { entries: entries.length, unpackedBytes: total };
}
