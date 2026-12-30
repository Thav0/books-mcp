// The words and the filter of the library page. They are kept apart from the markup so they can be checked alone.
import type { RunSummary, ShelfView, SourceRow } from "../../../src/app/contract.ts";
import { formatNumber } from "../lib/format.ts";

export type EvalStat = { value: string; note: string; delta?: { dir: "up" | "down" | "flat"; text: string } };

const FOUND = "Found in the first five";

// The hybrid count of the last eval, with its change against the baseline. Two runs with another number of
// questions cannot be subtracted, so the baseline is then said in full.
export function lastEvalStat(run: RunSummary | null, baseline: RunSummary | null): EvalStat {
  if (!run) return { value: "No eval yet", note: "An eval counts how often the right passage is in the first five." };
  const { recall5, total } = run.hybrid;
  const value = `${formatNumber(recall5)} of ${formatNumber(total)}`;
  if (!baseline) return { value, note: `${FOUND}. No baseline is pinned yet.` };
  if (baseline.id === run.id) return { value, note: `${FOUND}. This run is the baseline.` };

  const before = baseline.hybrid;
  if (before.total !== total) {
    const change = recall5 / total - before.recall5 / before.total;
    const dir = change > 0 ? "up" : change < 0 ? "down" : "flat";
    const text = `The baseline had ${formatNumber(before.recall5)} of ${formatNumber(before.total)}`;
    return { value, note: FOUND, delta: { dir, text } };
  }
  const change = recall5 - before.recall5;
  if (change === 0) return { value, note: FOUND, delta: { dir: "flat", text: "Same as the baseline" } };
  const text = `${change > 0 ? "+" : ""}${formatNumber(change)} against the baseline`;
  return { value, note: FOUND, delta: { dir: change > 0 ? "up" : "down", text } };
}

// Keeps the sources whose title or slug holds the text, and hides a shelf with none. With no text every shelf
// stays, an empty one too.
export function filterShelves(shelves: ShelfView[], text: string): { shelf: ShelfView; sources: SourceRow[] }[] {
  const wanted = text.trim().toLowerCase();
  const holds = (source: SourceRow) => source.title.toLowerCase().includes(wanted) || source.slug.toLowerCase().includes(wanted);
  if (!wanted) return shelves.map((shelf) => ({ shelf, sources: shelf.sources }));
  return shelves
    .map((shelf) => ({ shelf, sources: shelf.sources.filter(holds) }))
    .filter(({ sources }) => sources.length > 0);
}
