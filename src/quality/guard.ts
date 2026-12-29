// What a new source does to the search of the library. The live index and the guard copy are asked the same
// fixed queries, and the differences become blocks, warnings and notes. Nothing here writes to an index.
import { readFileSync } from "node:fs";
import { rowsFingerprint } from "../backup.ts";
import { readCatalog } from "../catalog.ts";
import { changeIdOf, indexState, type Db } from "../db.ts";
import type { Duplicate } from "../guard/duplicates.ts";
import type { ContentFlag } from "../guard/hygiene.ts";
import type { Chunk } from "../ingest/chunk.ts";
import type { SearchOptions } from "../search.ts";
import { EVAL_LIMIT, metricsOf, runEval, type QuestionResult } from "./eval.ts";
import { hashOf, type GoldenQuestion, type GuardQuery } from "./golden.ts";
import { takeSnapshot, type SnapshotItem } from "./snapshot.ts";
import type { Verdict } from "./verdict.ts";

export const MRR_DROP = 0.02;
export type GuardLevel = "block" | "warn" | "note";
export type GuardRule =
  | "golden-lost"
  | "vector-changed"
  | "row-count"
  | "mrr-fell"
  | "shelf-top5-moved"
  | "other-shelf-top5-moved"
  | "other-shelf-order"
  | "duplicate-file"
  | "duplicate-text"
  | "content-flag";
export type GuardFinding = {
  level: GuardLevel;
  rule: GuardRule;
  shelf: string;
  query: string | null;
  message: string;
  before?: string[];
  after?: string[];
};
export type GuardResult = {
  version: 1;
  at: string;
  ms: number;
  slug: string;
  shelfId: string;
  liveChangeId: string | null; // the state of the live index it was compared with, null when there was none
  liveRows?: string | null; // the rows of that index in a few numbers, because not every writer moves the change id
  filesSha256?: string; // set by the guard stage of a job: the files of the job that its copy was loaded from
  questionsSha256: string; // hashOf(the golden questions)
  guardQueriesSha256: string; // hashOf(the guard queries)
  compared: { golden: number; guardQueries: number };
  incoming: { question: string; rank: number | null; verdict: Verdict | null }[];
  findings: GuardFinding[];
  blocks: number;
  warnings: number;
  notes: number;
};

// One finding is the same finding in two runs when all that the owner reads of it is the same: the rule, the
// shelf, the query, the sentence and the list after the change. So a yes to one lost answer is not a yes to
// another one with the same words, and a yes to a small fall is not a yes to a larger one.
export function findingKey(finding: GuardFinding): string {
  return JSON.stringify([finding.rule, finding.shelf, finding.query, finding.message, finding.after ?? []]);
}

export type QueryLists = { vector: string[]; hybrid: string[]; fts: string[] };

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
const queryKey = (shelf: string, query: string) => JSON.stringify([shelf, query]);
// A golden question and a guard query with the same words have the same lists, and one finding says it.
const onceEach = (findings: GuardFinding[]) => [...new Map(findings.map((f) => [findingKey(f), f])).values()];

// The ids that one tool call would return. A saved snapshot holds longer lists than that.
const idsOf = (hits: readonly { id: string }[] = []) => hits.slice(0, EVAL_LIMIT).map((hit) => hit.id);
const listsOfQuestion = (result: QuestionResult | undefined): QueryLists => ({
  vector: idsOf(result?.modes.vector.top),
  hybrid: idsOf(result?.modes.hybrid.top),
  fts: [], // the eval has no text search list
});
const listsOfItem = (item: SnapshotItem | undefined): QueryLists => ({
  vector: idsOf(item?.vector),
  hybrid: idsOf(item?.hybrid),
  fts: item?.fts.slice(0, EVAL_LIMIT) ?? [],
});

// Rules 2, 5, 6 and 7 for one query, from its lists alone. `expectedLost` is true when rule 1 already blocks it.
export function judgeLists(input: {
  shelf: string;
  query: string;
  isDestination: boolean;
  before: QueryLists;
  after: QueryLists;
  expectedLost?: boolean;
}): GuardFinding[] {
  const { shelf, query, isDestination, before, after, expectedLost = false } = input;
  const finding = (level: GuardLevel, rule: GuardRule, message: string, was: string[], is: string[]): GuardFinding => ({
    level,
    rule,
    shelf,
    query,
    message,
    before: was,
    after: is,
  });
  const gone = before.hybrid.filter((id) => !after.hybrid.includes(id)).length;
  const otherFirst = before.hybrid[0] !== after.hybrid[0];
  const changes = [
    ...(gone ? [`${gone} of its ${before.hybrid.length} passages are gone`] : []),
    ...(otherFirst ? ["another passage is first"] : []),
  ].join(", and ");

  if (isDestination) {
    // A list that was empty, as on a new shelf, had nothing to lose.
    const kept = before.hybrid.length - gone;
    if (!before.hybrid.length || (kept >= before.hybrid.length / 2 && !otherFirst)) return [];
    const message = `the top ${EVAL_LIMIT} of the destination shelf moved: ${changes}.`;
    return [finding("warn", "shelf-top5-moved", message, before.hybrid, after.hybrid)];
  }

  const findings: GuardFinding[] = [];
  if (!sameList(before.vector, after.vector)) {
    const message = "the vector list of another shelf changed. A search filtered by shelf cannot do that, so this is a bug.";
    findings.push(finding("block", "vector-changed", message, before.vector, after.vector));
  }
  if (gone || otherFirst) {
    const message = `the top ${EVAL_LIMIT} of another shelf moved: ${changes}.`;
    if (!expectedLost) findings.push(finding("warn", "other-shelf-top5-moved", message, before.hybrid, after.hybrid));
  } else if (!sameList(before.hybrid, after.hybrid)) {
    const message = "the same passages of another shelf come in another order.";
    findings.push(finding("note", "other-shelf-order", message, before.hybrid, after.hybrid));
  } else if (!sameList(before.fts, after.fts)) {
    const message = "only the text search list of another shelf changed.";
    findings.push(finding("note", "other-shelf-order", message, before.fts, after.fts));
  }
  return findings;
}

const INDEX_TABLES = ["chunks", "chunks_vec", "chunks_fts"] as const;

// Rule 3. The rows are counted and not only looked for, because the text search table takes an id twice.
function rowCountFindings(copy: Db, slug: string, shelf: string, chunkFile: string): GuardFinding[] {
  const wanted = readFileSync(chunkFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line, i) => {
      try {
        return (JSON.parse(line) as Chunk).id;
      } catch {
        // The error of the parser is dropped, because it quotes the line, and that is text of the book.
        throw new Error(`line ${i + 1} of the chunk file of "${slug}" is not valid JSON, so the guard cannot count its chunks.`);
      }
    });
  const wrong = INDEX_TABLES.flatMap((table) => {
    const rows = new Map<string, number>();
    for (const { id } of copy.prepare(`select id from ${table}`).all() as { id: string }[]) {
      rows.set(id, (rows.get(id) ?? 0) + 1);
    }
    const off = wanted.filter((id) => rows.get(id) !== 1).length;
    return off ? [`${off} without exactly one row in ${table}`] : [];
  });
  const { n } = copy.prepare("select count(*) as n from chunks where book = ?").get(slug) as { n: number };
  if (n !== wanted.length) wrong.push(`${n} rows of this source in chunks`);
  if (!wrong.length) return [];
  const message = `the guard copy should hold each of the ${wanted.length} chunks of "${slug}" once, and it has ${wrong.join(", ")}.`;
  return [{ level: "block", rule: "row-count", shelf, query: null, message }];
}

// Rule 4, from the ranks of the same questions before and after.
function mrrFindings(shelf: string, ranks: { then: number | null; now: number | null }[]): GuardFinding[] {
  const mrrOf = (list: (number | null)[]) => metricsOf(list).reciprocalSum / (list.length || 1);
  const [was, is] = [mrrOf(ranks.map((r) => r.then)), mrrOf(ranks.map((r) => r.now))];
  // The small addition keeps the rounding of floats from turning a drop of exactly MRR_DROP into a larger one.
  if (was - is <= MRR_DROP + 1e-9) return [];
  const message = `MRR@${EVAL_LIMIT} of this shelf fell from ${was.toFixed(3)} to ${is.toFixed(3)} over ${ranks.length} golden questions.`;
  return [{ level: "warn", rule: "mrr-fell", shelf, query: null, message }];
}

export async function runGuard(input: {
  live: Db | null;
  copy: Db;
  slug: string;
  shelfId: string;
  chunkFile: string;
  golden: readonly GoldenQuestion[];
  guardQueries: readonly GuardQuery[];
  options?: SearchOptions;
  onProgress?: (done: number, total: number) => void;
}): Promise<GuardResult> {
  const startedAt = performance.now();
  const { live, copy, slug, shelfId, chunkFile, golden, guardQueries, options, onProgress } = input;
  const liveState = live ? indexState(live) : "empty";
  const liveChangeId = live && liveState !== "empty" ? changeIdOf(live) : null;
  const liveRows = live && liveState === "current" ? rowsFingerprint(live) : null;
  // A live index without a chunk has nothing that the new source could push away.
  const old = live && liveChangeId !== null && live.prepare("select 1 from chunks limit 1").get() ? live : null;

  const catalog = readCatalog(copy);
  const guarded = new Set(catalog.shelves.filter((shelf) => shelf.guarded).map((shelf) => shelf.id));
  const watched = guardQueries.filter((q) => q.shelf === shelfId || guarded.has(q.shelf));
  const queries = old ? [...new Map(watched.map((q) => [queryKey(q.shelf, q.query), q])).values()] : [];
  const questions = old ? golden : golden.filter((q) => q.book === slug);

  let done = 0;
  const step = () => onProgress?.(++done, questions.length + queries.length);
  const incoming: GuardResult["incoming"] = [];
  const lost: GuardFinding[] = [];
  const lostQueries = new Set<string>();
  const ranks: { then: number | null; now: number | null }[] = [];
  const lists: { shelf: string; query: string; before: QueryLists; after: QueryLists }[] = [];
  let compared = 0;

  // One question at a time, so both runs are of the same question and each one is a step of the progress.
  for (const question of questions) {
    const [now] = (await runEval(copy, [question], options)).results;
    if (question.book === slug) {
      if (now) {
        const { rank, verdict } = now.modes.hybrid;
        incoming.push({ question: question.question, rank, verdict });
      }
    } else if (old) {
      const [then] = (await runEval(old, [question], options)).results;
      if (then) {
        compared++;
        const { shelf } = then;
        const [was, is] = [then.modes.hybrid.rank, now?.modes.hybrid.rank ?? null];
        const [before, after] = [listsOfQuestion(then), listsOfQuestion(now)];
        if (was !== null && is === null) {
          const verdict = now?.modes.hybrid.verdict ?? "its source is gone";
          const message = `the expected passage of "${question.book}" was at rank ${was} and is not in the top ${EVAL_LIMIT} anymore (${verdict}).`;
          lost.push({
            level: "block",
            rule: "golden-lost",
            shelf,
            query: question.question,
            message,
            before: before.hybrid,
            after: after.hybrid,
          });
          lostQueries.add(queryKey(shelf, question.question));
        }
        if (shelf !== shelfId) lists.push({ shelf, query: question.question, before, after });
        else if (now) ranks.push({ then: was, now: is });
      }
    }
    step();
  }

  const liveCatalog = readCatalog(old);
  const snapshotOptions = { ...options, top: EVAL_LIMIT, ftsTop: EVAL_LIMIT };
  for (const query of queries) {
    const [then] = await takeSnapshot(old!, liveCatalog, [query], snapshotOptions);
    const [now] = await takeSnapshot(copy, catalog, [query], snapshotOptions);
    lists.push({ shelf: query.shelf, query: query.query, before: listsOfItem(then), after: listsOfItem(now) });
    step();
  }

  const findings = [
    ...rowCountFindings(copy, slug, shelfId, chunkFile),
    ...lost,
    ...mrrFindings(shelfId, ranks),
    ...onceEach(
      lists.flatMap((item) =>
        judgeLists({
          ...item,
          isDestination: item.shelf === shelfId,
          expectedLost: lostQueries.has(queryKey(item.shelf, item.query)),
        }),
      ),
    ),
  ];
  return {
    version: 1,
    at: new Date().toISOString(),
    ms: Math.round(performance.now() - startedAt),
    slug,
    shelfId,
    liveChangeId,
    liveRows,
    questionsSha256: hashOf(golden),
    guardQueriesSha256: hashOf(guardQueries),
    compared: { golden: compared, guardQueries: queries.length },
    incoming,
    findings,
    ...countsOf(findings),
  };
}

export function countsOf(findings: readonly GuardFinding[]): Pick<GuardResult, "blocks" | "warnings" | "notes"> {
  const count = (level: GuardLevel) => findings.filter((f) => f.level === level).length;
  return { blocks: count("block"), warnings: count("warn"), notes: count("note") };
}

// The guard and the dry run say with the same sentence that the library seems to hold a source already.
export function duplicateSentence({ slug, by }: Duplicate, incoming: string): string {
  const said =
    by === "file"
      ? `this file is already in the library as "${slug}"`
      : `the words of this source are already in the library as "${slug}", from another file`;
  return slug === incoming ? `${said}, which this import replaces` : said;
}

const FLAG_WORDS: Record<ContentFlag["kind"], [one: string, many: string]> = {
  instruction: ["line reads like an order to an AI tool", "lines read like an order to an AI tool"],
  base64: ["long run of base64", "long runs of base64"],
  secret: ["string shaped like a secret", "strings shaped like a secret"],
};

// The sentence holds numbers only, because the text that matched may be a real secret. A flag lists the
// numbers of its first 10 lines.
export function flagSentence({ kind, count, lines }: ContentFlag): string {
  const [one, many] = FLAG_WORDS[kind];
  const more = lines.length === 10 && count > 10 ? ", ..." : "";
  return `${count} ${count === 1 ? one : many} (line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}${more})`;
}

// The owner has to see the notes of these rules. All the other notes are only counted.
const SHOWN_NOTES: readonly GuardRule[] = ["duplicate-file", "duplicate-text", "content-flag"];

// It prints the blocks first, then the warnings and then the notes above, each with its two lists.
export function formatFindings(findings: readonly GuardFinding[]): string[] {
  const shown = [
    ...findings.filter((f) => f.level === "block"),
    ...findings.filter((f) => f.level === "warn"),
    ...findings.filter((f) => f.level === "note" && SHOWN_NOTES.includes(f.rule)),
  ];
  return shown.flatMap(({ level, rule, shelf, query, message, before, after }) => [
    `  ${level} ${rule} [${shelf}]${query === null ? "" : ` "${query}"`}: ${message}`,
    ...(before ? [`    before: ${before.join(" ")}`] : []),
    ...(after ? [`    after:  ${after.join(" ")}`] : []),
  ]);
}

// The output for a person. It holds question texts and chunk ids, and nothing of a passage.
export function formatGuard(result: GuardResult): string[] {
  const { blocks, warnings, notes, compared, ms, findings, incoming } = result;
  const lines = [
    `guard: ${blocks} blocks, ${warnings} warnings, ${notes} notes (${compared.golden} golden questions and ${compared.guardQueries} guard queries compared, ${ms} ms)`,
  ];
  if (!blocks && !warnings) lines.push("guard: nothing stands in the way of a promote");
  lines.push(...formatFindings(findings));
  for (const { question, rank, verdict } of incoming) {
    lines.push(`  new source, "${question}": ${rank === null ? `miss (${verdict})` : `rank ${rank}`}`);
  }
  return lines;
}

// The rules for lists alone, on two saved snapshots of an import that already happened.
export function replaySnapshots(
  before: readonly SnapshotItem[],
  after: readonly SnapshotItem[],
  destination: string,
): GuardFinding[] {
  const later = new Map(after.map((item) => [queryKey(item.shelf, item.query), item]));
  return onceEach(
    before.flatMap((then) => {
      const now = later.get(queryKey(then.shelf, then.query));
      if (!now) return [];
      return judgeLists({
        shelf: then.shelf,
        query: then.query,
        isDestination: then.shelf === destination,
        before: listsOfItem(then),
        after: listsOfItem(now),
      });
    }),
  );
}
