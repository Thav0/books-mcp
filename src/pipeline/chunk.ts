// The third stage: the Markdown file of the job becomes its chunks, one JSON line each, and the report
// about them.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chunkMarkdown, toJsonl } from "../ingest/chunk.ts";
import { qualityReport } from "../quality/report.ts";
import { writeFileAtomic } from "./files.ts";
import type { Stage } from "./types.ts";

export const qualityFile = (dir: string, slug: string) => join(dir, `${slug}.quality.json`);

export const chunkStage: Stage = {
  name: "chunk",
  outputs: (ctx) => [join(ctx.dir, `${ctx.slug}.jsonl`), qualityFile(ctx.dir, ctx.slug)],
  async run(ctx) {
    const markdown = await readFile(join(ctx.dir, `${ctx.slug}.md`), "utf8");
    const chunks = await chunkMarkdown(markdown, ctx.slug);
    if (!chunks.length) throw new Error("this source has no text to search: it gives no chunk");
    // Written first, so a chunk file with its final name always has its report.
    await writeFileAtomic(qualityFile(ctx.dir, ctx.slug), `${JSON.stringify(qualityReport(chunks), null, 2)}\n`);
    await writeFileAtomic(join(ctx.dir, `${ctx.slug}.jsonl`), toJsonl(chunks), "chunk:before-rename");
  },
};
