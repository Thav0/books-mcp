// The first stage: what kind of file was dropped, a copy of it, and the catalog row to be.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { writeFileAtomic } from "./files.ts";
import type { SourceFile, Stage } from "./types.ts";

const EXTENSIONS = { epub: "epub", markdown: "md", srt: "srt" } as const;

export type SourceType = keyof typeof EXTENSIONS;
export type Detected = { type: SourceType; ext: string; bytes: number; sha256: string };

function isEpub(data: Buffer): boolean {
  try {
    const mimetype = new AdmZip(data).getEntry("mimetype");
    return mimetype?.getData().toString("utf8").trim() === "application/epub+zip";
  } catch {
    // A damaged zip is not an EPUB, and the caller says which types it reads.
    return false;
  }
}

// The content decides and never the name, because a file can have any name.
export function detectType(data: Buffer): SourceType | null {
  if (data.subarray(0, 4).toString("latin1") === "PK\x03\x04") return isEpub(data) ? "epub" : null;
  if (data.includes(0)) return null;
  let text: string;
  try {
    // The decoder also drops a byte order mark, so the first line below is the real one.
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
  const [first = "", second = ""] = text.trimStart().split("\n", 2);
  return /^\d+\s*$/.test(first) && second.includes("-->") ? "srt" : "markdown";
}

export function readDetected(dir: string): Detected | undefined {
  const file = join(dir, "detect.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Detected) : undefined;
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export const detectStage: Stage = {
  name: "detect",
  outputs(ctx) {
    // The name of the copy depends on the type, which is known only after this stage ran.
    const detected = readDetected(ctx.dir);
    const copy = detected ? [join(ctx.dir, `original.${detected.ext}`)] : [];
    return [...copy, join(ctx.dir, "source.json"), join(ctx.dir, "detect.json")];
  },
  async run(ctx) {
    const data = await readFile(ctx.input);
    const type = detectType(data);
    if (!type) throw new Error("this file cannot be read: a source is an EPUB, a Markdown text or an SRT text");
    const ext = EXTENSIONS[type];
    const sha256 = createHash("sha256").update(data).digest("hex");
    const source: SourceFile = {
      source: ctx.job.source,
      shelf: ctx.job.shelf,
      jobId: ctx.job.id,
      originName: ctx.job.originName,
      originSha256: sha256,
      settings: ctx.settings,
    };
    await writeFileAtomic(join(ctx.dir, `original.${ext}`), data);
    await writeFileAtomic(join(ctx.dir, "source.json"), json(source));
    // Written last: when it exists, the two files above exist too.
    const detected: Detected = { type, ext, bytes: data.length, sha256 };
    await writeFileAtomic(join(ctx.dir, "detect.json"), json(detected));
  },
};
