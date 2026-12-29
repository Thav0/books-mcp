// The shape of a Markdown text in numbers, so that two converters can be compared on one file without
// anyone reading the text. It holds counts only.

export type Structure = {
  headings: Record<string, number>; // "1" to "6": how many headings of that level
  headingsTotal: number;
  words: number;
  longestRunWords: number; // the most words between two headings, or before the first one
};

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+\S/;

export function structureOf(markdown: string): Structure {
  const headings: Record<string, number> = {};
  let headingsTotal = 0;
  let words = 0;
  let run = 0;
  let longestRunWords = 0;
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    // A "#" inside a code block is code, not a heading.
    const level = fenced ? undefined : HEADING.exec(line)?.[1]!.length;
    if (level !== undefined) {
      headings[level] = (headings[level] ?? 0) + 1;
      headingsTotal++;
      longestRunWords = Math.max(longestRunWords, run);
      run = 0;
      continue;
    }
    const count = line.split(/\s+/).filter(Boolean).length;
    words += count;
    run += count;
  }
  return { headings, headingsTotal, words, longestRunWords: Math.max(longestRunWords, run) };
}

export function formatStructure(structure: Structure): string[] {
  const levels = Object.entries(structure.headings).map(([level, count]) => `${level}: ${count}`);
  return [
    `headings: ${structure.headingsTotal}${levels.length ? ` (by level ${levels.join(", ")})` : ""}`,
    `words: ${structure.words}, longest run with no heading: ${structure.longestRunWords}`,
  ];
}
