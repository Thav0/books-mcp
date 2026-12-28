// The second stage: the copy of the dropped file becomes one Markdown file.
import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { epubToMarkdown } from "../ingest/epub-to-md.ts";
import { srtToMarkdown } from "../ingest/srt-to-md.ts";
import { readDetected } from "./detect.ts";
import { writeFileAtomic } from "./files.ts";
import type { Stage, StageContext } from "./types.ts";

const run = promisify(execFile);

async function pandocVersion(): Promise<string> {
  try {
    const { stdout } = await run("pandoc", ["--version"]);
    return /^pandoc(?:\.exe)?\s+(\S+)/.exec(stdout)?.[1] ?? "";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error("pandoc is not installed, and it is needed to read an EPUB. Install it, then run this job again.");
  }
}

type Converted = { markdown: string; converter: string; converterVersion: string | null };

// A byte order mark at the start of a text is not part of it. Left in, it sits before the first "#", and
// the first heading of the file is then read as plain text.
async function readText(file: string): Promise<string> {
  const text = await readFile(file, "utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

async function convert(ctx: StageContext): Promise<Converted> {
  const detected = readDetected(ctx.dir)!;
  const original = join(ctx.dir, `original.${detected.ext}`);
  if (detected.type === "markdown") {
    return { markdown: await readText(original), converter: "markdown", converterVersion: null };
  }
  if (detected.type === "srt") {
    const markdown = srtToMarkdown(await readText(original), ctx.job.source.title);
    return { markdown, converter: "srt", converterVersion: null };
  }
  const converterVersion = await pandocVersion();
  try {
    return { markdown: await epubToMarkdown(original, ctx.dir, undefined, ctx.signal), converter: "pandoc", converterVersion };
  } catch (error) {
    // pandoc was stopped because the job was, so the stage ends the way the signal says.
    if (ctx.signal.aborted) throw ctx.signal.reason;
    throw error;
  } finally {
    // The rewritten copy of the EPUB is only the input of pandoc.
    await rm(join(ctx.dir, "original.fixed.epub"), { force: true });
  }
}

export const convertStage: Stage = {
  name: "convert",
  outputs: (ctx) => [join(ctx.dir, `${ctx.slug}.md`), join(ctx.dir, "convert.json")],
  async run(ctx) {
    const { markdown, converter, converterVersion } = await convert(ctx);
    await writeFileAtomic(join(ctx.dir, "convert.json"), `${JSON.stringify({ converter, converterVersion }, null, 2)}\n`);
    await writeFileAtomic(join(ctx.dir, `${ctx.slug}.md`), markdown, "convert:before-rename");
  },
};
