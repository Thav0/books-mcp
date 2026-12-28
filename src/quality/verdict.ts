// Why a golden question found no answer in its top hits, so a person knows what to fix.
import type { Hit } from "../search.ts";
import type { GoldenQuestion } from "./golden.ts";

export type Verdict = "wrong label" | "crowded out" | "real miss";

// For a question that missed. `top` is what the search returned, best first, and `limit` is how many it
// asked for.
export function verdictOf(
  golden: GoldenQuestion,
  top: readonly Pick<Hit, "book" | "headings">[],
  limit: number,
): Verdict {
  // The expected source was found, so only the heading of the question did not match. This comes first:
  // a list that only holds the expected source is not crowded out.
  if (top.some((hit) => hit.book === golden.book)) return "wrong label";
  const [first] = top;
  if (first && top.length === limit && top.every((hit) => hit.book === first.book)) return "crowded out";
  return "real miss";
}
