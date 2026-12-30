// Words and small parts that more than one tab of the quality page uses.
import type { RunFlip, RunSummary, ShelfView } from "../../../src/app/contract.ts";
import { Badge } from "../kit/index.tsx";
import { formatNumber } from "../lib/format.ts";
import { useApi } from "../state.ts";

export const countOf = (hit: number, total: number) => `${formatNumber(hit)} of ${formatNumber(total)}`;

// The list is never empty where this is called. The highest number is the newest run.
export const latestRun = (runs: RunSummary[]) => runs.reduce((a, b) => (b.id > a.id ? b : a));

// The eval names a shelf and a source by their ids, and a person knows their titles. A full title can hold
// the authors, the year and the licence, so the lists show the short one.
export function useNames() {
  const shelves = useApi<ShelfView[]>("/api/shelves").data ?? [];
  const sourceOf = (slug: string) => shelves.flatMap((shelf) => shelf.sources).find((source) => source.slug === slug);
  return {
    shelf: (id: string) => shelves.find((shelf) => shelf.id === id)?.title ?? id,
    source: (slug: string) => sourceOf(slug)?.shortTitle || slug,
    fullTitle: (slug: string) => sourceOf(slug)?.title ?? slug,
  };
}

const MODE_WORDS = { hybrid: "Hybrid search", vector: "Vector search" };

function placeWords(before: number | null, after: number | null): string {
  if (before === null) return after === null ? "not found in either run" : `not found to found (place ${after})`;
  if (after === null) return `found (place ${before}) to not found`;
  return `place ${before} to place ${after}`;
}

export function FlipList({ flips }: { flips: RunFlip[] }) {
  const names = useNames();
  if (!flips.length) return <p className="muted">No question changed place.</p>;
  return (
    <ul className="quality-list">
      {flips.map((flip) => {
        const better = (flip.after ?? Infinity) < (flip.before ?? Infinity);
        return (
          <li key={`${flip.mode}\n${flip.book}\n${flip.question}`} className="row">
            <Badge tone={better ? "ok" : "warn"} icon={better ? "arrow-up" : "arrow-down"}>
              {better ? "Better" : "Worse"}
            </Badge>
            <span className="strong">{flip.question}</span>
            <span className="muted small">
              {names.source(flip.book)}. {MODE_WORDS[flip.mode]}: {placeWords(flip.before, flip.after)}.
            </span>
          </li>
        );
      })}
    </ul>
  );
}
