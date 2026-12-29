// What a person can check about the chunks of a source in seconds, before minutes are spent on embedding
// it. The report holds numbers, ids and headings, and never the text of a chunk.
import type { Chunk } from "../ingest/chunk.ts";

export const TINY_TOKENS = 50;
export const OVERSIZED_TOKENS = 1000;
const LISTED = 20;
// The target for one chunk a call.
const CHUNKS_PER_SECOND = 10;
const FRONT_MATTER =
  /\b(copyright|contents|table of contents|dedication|acknowledgments|acknowledgements|about the author|title page|also by|praise for|index)\b/i;

type Listed = { limit: number; count: number; ids: string[] };

export type QualityReport = {
  chunks: number;
  tokens: { total: number; min: number; median: number; average: number; max: number };
  tiny: Listed;
  oversized: Listed;
  headingDepth: Record<string, number>; // "0" for a chunk with no heading, "1", "2", ...
  frontMatter: { count: number; headings: string[] };
  duplicates: { groups: number; chunks: number };
  estimatedEmbedSeconds: number;
};

export function qualityReport(chunks: Chunk[], chunksPerSecond: number = CHUNKS_PER_SECOND): QualityReport {
  const sizes = chunks.map((chunk) => chunk.tokens).sort((a, b) => a - b);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  // With an even count the two middle sizes share the median.
  const middle = (sizes.length - 1) / 2;
  const median = Math.round(((sizes[Math.floor(middle)] ?? 0) + (sizes[Math.ceil(middle)] ?? 0)) / 2);

  const listed = (limit: number, found: Chunk[]): Listed => ({
    limit,
    count: found.length,
    ids: found.slice(0, LISTED).map((chunk) => chunk.id),
  });

  const headingDepth: Record<string, number> = {};
  const texts = new Map<string, number>();
  for (const { headings, text } of chunks) {
    headingDepth[headings.length] = (headingDepth[headings.length] ?? 0) + 1;
    const same = text.toLowerCase().replace(/\s+/g, " ").trim();
    texts.set(same, (texts.get(same) ?? 0) + 1);
  }
  const repeated = [...texts.values()].filter((count) => count > 1);
  const frontMatter = chunks.flatMap(({ headings }) => {
    const last = headings.at(-1);
    return last !== undefined && FRONT_MATTER.test(last) ? [last] : [];
  });

  return {
    chunks: chunks.length,
    tokens: {
      total,
      min: sizes[0] ?? 0,
      median,
      average: chunks.length ? Math.round(total / chunks.length) : 0,
      max: sizes.at(-1) ?? 0,
    },
    tiny: listed(TINY_TOKENS, chunks.filter((chunk) => chunk.tokens < TINY_TOKENS)),
    oversized: listed(OVERSIZED_TOKENS, chunks.filter((chunk) => chunk.tokens > OVERSIZED_TOKENS)),
    headingDepth,
    frontMatter: { count: frontMatter.length, headings: [...new Set(frontMatter)].slice(0, LISTED) },
    duplicates: { groups: repeated.length, chunks: repeated.reduce((sum, count) => sum + count, 0) },
    estimatedEmbedSeconds: chunks.length / chunksPerSecond,
  };
}

export function formatQualityReport(report: QualityReport): string[] {
  const { chunks, tokens, tiny, oversized, headingDepth, frontMatter, duplicates } = report;
  const named = (names: string[], count: number, separator: string) =>
    names.length ? ` (${names.join(separator)}${count > names.length ? `${separator}...` : ""})` : "";
  const depths = Object.entries(headingDepth).map(([depth, count]) => `${depth}: ${count}`);
  return [
    `chunks: ${chunks}, ${tokens.total} tokens (smallest ${tokens.min}, median ${tokens.median}, average ${tokens.average}, largest ${tokens.max})`,
    `tiny, under ${tiny.limit} tokens: ${tiny.count}${named(tiny.ids, tiny.count, ", ")}`,
    `oversized, over ${oversized.limit} tokens: ${oversized.count}${named(oversized.ids, oversized.count, ", ")}`,
    `chunks by heading depth: ${depths.join(", ")}`,
    // The count is of chunks and the names are of headings, so only a full list of names can be cut short.
    `front matter candidates: ${frontMatter.count}${named(frontMatter.headings, frontMatter.headings.length, "; ")}`,
    `duplicate text: ${duplicates.groups} groups, ${duplicates.chunks} chunks`,
    `estimated embedding time: ${Math.ceil(report.estimatedEmbedSeconds)} s`,
  ];
}
