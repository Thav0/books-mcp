// The second stage: the copy of the dropped file becomes one Markdown file.
import { join } from "node:path";
import { pickConverter } from "../convert/index.ts";
import { structureOf } from "../convert/structure.ts";
import { ConverterFailed } from "../convert/types.ts";
import { normalizedTextSha256 } from "../guard/duplicates.ts";
import { cleanText, flagContent } from "../guard/hygiene.ts";
import { readDetected } from "./detect.ts";
import { writeFileAtomic } from "./files.ts";
import type { Stage, StageContext } from "./types.ts";

async function convert(ctx: StageContext) {
  const detected = readDetected(ctx.dir)!;
  const { converter, version } = await pickConverter(detected.type, ctx.settings.converter);
  try {
    const markdown = await converter.convert({
      file: join(ctx.dir, `original.${detected.ext}`),
      type: detected.type,
      title: ctx.job.source.title,
      workDir: ctx.dir,
      signal: ctx.signal,
      report: (progress) => ctx.report({ stage: "convert", ...progress }),
    });
    return { markdown, converter: converter.id, converterVersion: version };
  } catch (error) {
    // The converter was stopped because the job was, so the stage ends the way the signal says.
    if (ctx.signal.aborted) throw ctx.signal.reason;
    throw error;
  }
}

export const convertStage: Stage = {
  name: "convert",
  outputs: (ctx) => [join(ctx.dir, `${ctx.slug}.md`), join(ctx.dir, "convert.json")],
  async run(ctx) {
    const { markdown: raw, converter, converterVersion } = await convert(ctx);
    // The cleaning also ends the text with one line break and leaves no run of blank lines outside code. The
    // hash, the flags and the counts are of the text as it is written, so their line numbers fit the file.
    const { text: markdown, removed } = cleanText(raw);
    if (!markdown.trim()) throw new ConverterFailed("this file has no text");
    const facts = {
      converter,
      converterVersion,
      textSha256: normalizedTextSha256(markdown),
      removed,
      flags: flagContent(markdown),
      structure: structureOf(markdown),
    };
    await writeFileAtomic(join(ctx.dir, "convert.json"), `${JSON.stringify(facts, null, 2)}\n`);
    await writeFileAtomic(join(ctx.dir, `${ctx.slug}.md`), markdown, "convert:before-rename");
  },
};
