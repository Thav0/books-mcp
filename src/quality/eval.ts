// The golden questions asked of the index: where each one found its answer, three numbers for the whole
// library and for each shelf, and the runs that are kept, so a change can be held against a baseline.
import { parseArgs } from "node:util";
import { booksOf, readCatalog, shelfOf } from "../catalog.ts";
import { changeIdOf, openAppDatabase, openDatabase, type Db } from "../db.ts";
import { getEmbedder } from "../embedding.ts";
import { searchHybrid, searchVector, type SearchOptions } from "../search.ts";
import { cachedQueryEmbedder } from "./cache.ts";
import { hashOf, matchesGolden, readGolden, type GoldenQuestion } from "./golden.ts";
import { verdictOf, type Verdict } from "./verdict.ts";

export const EVAL_LIMIT = 5;
export type EvalMode = "vector" | "hybrid";
export const EVAL_MODES: readonly EvalMode[] = ["vector", "hybrid"];
export type Metrics = { total: number; hit1: number; recall5: number; reciprocalSum: number }; // MRR@5 is reciprocalSum / total
export type TopHit = { id: string; book: string; headings: string[] };
export type ModeResult = { rank: number | null; top: TopHit[]; verdict: Verdict | null }; // rank from 1, null for a miss
export type QuestionResult = {
  position: number;
  golden: GoldenQuestion;
  shelf: string;
  modes: Record<EvalMode, ModeResult>;
};
export type EvalResult = {
  changeId: string; // of the index that was read, "" when it has none
  questionsSha256: string; // hashOf(questions), over every question given
  counted: number;
  notCounted: number; // questions whose source has no row in the catalog
  results: QuestionResult[]; // the counted questions, in the order of the file
  metrics: Record<EvalMode, { all: Metrics; shelves: Record<string, Metrics> }>;
};

const SEARCHES = { vector: searchVector, hybrid: searchHybrid };

export function metricsOf(ranks: readonly (number | null)[]): Metrics {
  const found = ranks.filter((rank) => rank !== null);
  return {
    total: ranks.length,
    hit1: found.filter((rank) => rank === 1).length,
    recall5: found.length,
    reciprocalSum: found.reduce((sum, rank) => sum + 1 / rank, 0),
  };
}

// The shelves come in the order in which the questions first name them.
function summaryOf(results: readonly QuestionResult[], mode: EvalMode): { all: Metrics; shelves: Record<string, Metrics> } {
  const ranksOf = (entries: readonly QuestionResult[]) => metricsOf(entries.map((entry) => entry.modes[mode].rank));
  const shelves = [...new Set(results.map((entry) => entry.shelf))];
  return {
    all: ranksOf(results),
    shelves: Object.fromEntries(shelves.map((shelf) => [shelf, ranksOf(results.filter((entry) => entry.shelf === shelf))])),
  };
}

// Each question is searched inside the shelf of its expected source, the same way each MCP tool searches.
export async function runEval(
  db: Db,
  questions: readonly GoldenQuestion[],
  options?: SearchOptions,
): Promise<EvalResult> {
  const catalog = readCatalog(db);
  const changeId = changeIdOf(db);
  const results: QuestionResult[] = [];
  for (const [position, golden] of questions.entries()) {
    // A source that is not in the library cannot be found, so its questions wait until it is back.
    const shelf = shelfOf(catalog, golden.book)?.id;
    if (!shelf) continue;
    const books = booksOf(catalog, shelf);
    const modes = {} as Record<EvalMode, ModeResult>;
    for (const mode of EVAL_MODES) {
      const hits = await SEARCHES[mode](db, golden.question, EVAL_LIMIT, books, options);
      const found = hits.findIndex((hit) => matchesGolden(hit, golden));
      modes[mode] = {
        rank: found < 0 ? null : found + 1,
        top: hits.map(({ id, book, headings }) => ({ id, book, headings })),
        verdict: found < 0 ? verdictOf(golden, hits, EVAL_LIMIT) : null,
      };
    }
    results.push({ position, golden, shelf, modes });
  }
  return {
    changeId,
    questionsSha256: hashOf(questions),
    counted: results.length,
    notCounted: questions.length - results.length,
    results,
    metrics: { vector: summaryOf(results, "vector"), hybrid: summaryOf(results, "hybrid") },
  };
}

// The output of the command. It holds question texts and numbers, and nothing of a passage.
export function formatEval(result: EvalResult): string[] {
  const { results, metrics, notCounted } = result;
  const missesOf = (mode: EvalMode) => results.filter((entry) => entry.modes[mode].rank === null);
  const lines: string[] = [];
  for (const mode of EVAL_MODES) {
    const { all, shelves } = metrics[mode];
    const perShelf = Object.entries(shelves).map(([shelf, m]) => `${shelf} ${m.recall5}/${m.total}`).join(", ");
    lines.push(`${mode}: recall@${EVAL_LIMIT} = ${all.recall5}/${all.total} (${perShelf})`);
    lines.push(...missesOf(mode).map((entry) => `  miss: ${entry.golden.question}`));
  }
  if (notCounted === 1) lines.push("1 question does not count: its source is not in the library");
  if (notCounted > 1) lines.push(`${notCounted} questions do not count: their source is not in the library`);

  lines.push("hit@1 | recall@5 | MRR@5");
  for (const mode of EVAL_MODES) {
    const { all, shelves } = metrics[mode];
    for (const [name, m] of [...Object.entries(shelves), ["all", all] as const]) {
      const mrr = (m.reciprocalSum / (m.total || 1)).toFixed(3);
      lines.push(`  ${mode} ${name}: ${m.hit1}/${m.total} | ${m.recall5}/${m.total} | ${mrr}`);
    }
  }

  const verdicts = EVAL_MODES.flatMap((mode) =>
    missesOf(mode).map((entry) => `  ${mode}, ${entry.modes[mode].verdict}: ${entry.golden.question}`),
  );
  if (verdicts.length) lines.push("verdicts", ...verdicts);
  return lines;
}

export type StoredRun = {
  id: number;
  at: string;
  trigger: string;
  pinned: boolean;
  model: string;
  dtype: string;
  packageVersion: string;
  result: EvalResult;
};

function inTransaction<T>(db: Db, work: () => T): T {
  db.exec("begin immediate");
  try {
    const value = work();
    db.exec("commit");
    return value;
  } catch (error) {
    // SQLite ends the transaction by itself after some errors, such as a full disk.
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
}

export function storeRun(appDb: Db, result: EvalResult, trigger: string): number {
  const { profile, packageVersion } = getEmbedder();
  return inTransaction(appDb, () => {
    const { lastInsertRowid } = appDb
      .prepare(
        `insert into eval_runs
           (at, trigger, model, dtype, package_version, questions_sha256, change_id, counted, not_counted, metrics_json)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        trigger,
        profile.model,
        profile.dtype,
        packageVersion,
        result.questionsSha256,
        result.changeId,
        result.counted,
        result.notCounted,
        JSON.stringify(result.metrics),
      );
    const id = Number(lastInsertRowid);
    const insert = appDb.prepare(
      `insert into eval_results (run_id, mode, position, question, book, heading, shelf, rank, verdict, top_json)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const { position, golden, shelf, modes } of result.results) {
      for (const mode of EVAL_MODES) {
        const { rank, verdict, top } = modes[mode];
        // The whole golden question goes with the hits, because not every field of it has a column.
        const detail = JSON.stringify({ golden, top });
        insert.run(id, mode, position, golden.question, golden.book, golden.heading ?? null, shelf, rank, verdict, detail);
      }
    }
    return id;
  });
}

type RunRow = {
  id: number;
  at: string;
  trigger: string;
  pinned: number;
  model: string;
  dtype: string;
  package_version: string;
};
const RUN_COLUMNS = "id, at, trigger, pinned, model, dtype, package_version";

function runOf({ id, at, trigger, pinned, model, dtype, package_version }: RunRow): Omit<StoredRun, "result"> {
  return { id, at, trigger, pinned: pinned === 1, model, dtype, packageVersion: package_version };
}

export function readRun(appDb: Db, id: number): StoredRun | null {
  const run = appDb
    .prepare(
      `select ${RUN_COLUMNS}, questions_sha256, change_id, counted, not_counted, metrics_json
       from eval_runs where id = ?`,
    )
    .get(id) as
    | (RunRow & {
        questions_sha256: string;
        change_id: string;
        counted: number;
        not_counted: number;
        metrics_json: string;
      })
    | undefined;
  if (!run) return null;
  const rows = appDb
    .prepare("select mode, position, shelf, rank, verdict, top_json from eval_results where run_id = ? order by position")
    .all(id) as {
    mode: EvalMode;
    position: number;
    shelf: string;
    rank: number | null;
    verdict: Verdict | null;
    top_json: string;
  }[];

  const results = new Map<number, QuestionResult>();
  for (const { mode, position, shelf, rank, verdict, top_json } of rows) {
    const { golden, top } = JSON.parse(top_json) as { golden: GoldenQuestion; top: TopHit[] };
    const entry = results.get(position) ?? { position, golden, shelf, modes: {} as Record<EvalMode, ModeResult> };
    entry.modes[mode] = { rank, top, verdict };
    results.set(position, entry);
  }
  return {
    ...runOf(run),
    result: {
      changeId: run.change_id,
      questionsSha256: run.questions_sha256,
      counted: run.counted,
      notCounted: run.not_counted,
      results: [...results.values()],
      metrics: JSON.parse(run.metrics_json) as EvalResult["metrics"],
    },
  };
}

// The newest run comes first.
export function listRuns(appDb: Db): Omit<StoredRun, "result">[] {
  const rows = appDb.prepare(`select ${RUN_COLUMNS} from eval_runs order by id desc`).all() as RunRow[];
  return rows.map(runOf);
}

export type RunMetrics = Omit<StoredRun, "result"> & { metrics: EvalResult["metrics"] };

// The newest run comes first. It reads the numbers of each run and none of its questions, so a long list
// of runs stays cheap.
export function listRunMetrics(appDb: Db): RunMetrics[] {
  const rows = appDb.prepare(`select ${RUN_COLUMNS}, metrics_json from eval_runs order by id desc`).all() as (RunRow & {
    metrics_json: string;
  })[];
  return rows.map((row) => ({ ...runOf(row), metrics: JSON.parse(row.metrics_json) as EvalResult["metrics"] }));
}

// Only this moves the pin, so a later run never takes the place of the baseline by itself.
export function pinBaseline(appDb: Db, id: number): void {
  inTransaction(appDb, () => {
    appDb.prepare("update eval_runs set pinned = 0 where pinned = 1").run();
    const { changes } = appDb.prepare("update eval_runs set pinned = 1 where id = ?").run(id);
    // The throw also takes back the line above.
    if (!changes) throw new Error(`there is no eval run ${id}`);
  });
}

export function readBaseline(appDb: Db): StoredRun | null {
  const row = appDb.prepare("select id from eval_runs where pinned = 1").get() as { id: number } | undefined;
  return row ? readRun(appDb, row.id) : null;
}

export type Flip = { question: string; book: string; mode: EvalMode; before: number | null; after: number | null };

// A question is the same one in two runs when its text and its source are the same. When two lines have
// both the same, the first is matched with the first and the second with the second.
export function identitiesOf(rows: readonly { question: string; book: string }[]): string[] {
  const seen = new Map<string, number>();
  return rows.map(({ question, book }) => {
    const identity = JSON.stringify([question, book]);
    const nth = seen.get(identity) ?? 0;
    seen.set(identity, nth + 1);
    return `${nth} ${identity}`;
  });
}

function byIdentity(result: EvalResult): Map<string, QuestionResult> {
  const keys = identitiesOf(result.results.map((entry) => entry.golden));
  return new Map(result.results.map((entry, i) => [keys[i]!, entry]));
}

export function compareRuns(before: EvalResult, after: EvalResult): { compared: number; flips: Flip[] } {
  const earlier = byIdentity(before);
  const pairs = [...byIdentity(after)].flatMap(([identity, now]) => {
    const then = earlier.get(identity);
    return then ? [{ then, now }] : [];
  });
  const flips = EVAL_MODES.flatMap((mode) =>
    pairs.flatMap(({ then, now }) => {
      const [from, to] = [then.modes[mode].rank, now.modes[mode].rank];
      // Only a move in or out of the top 5, or in or out of first place, is a change.
      if ((from === null) === (to === null) && (from === 1) === (to === 1)) return [];
      const { question, book } = now.golden;
      return [{ question, book, mode, before: from, after: to }];
    }),
  );
  return { compared: pairs.length, flips };
}

const USAGE = "usage: node src/eval.ts [--pin] [--trigger <text>]";

function readFlags(args: string[]): { pin: boolean; trigger: string } {
  try {
    const { values } = parseArgs({ args, options: { pin: { type: "boolean" }, trigger: { type: "string" } } });
    return { pin: values.pin ?? false, trigger: values.trigger ?? "manual" };
  } catch {
    throw new Error(USAGE);
  }
}

export async function evalCommand(args: string[], log: (line: string) => void): Promise<void> {
  const { pin, trigger } = readFlags(args);
  const index = openDatabase({ readOnly: true });
  try {
    const appDb = openAppDatabase();
    try {
      const cache = cachedQueryEmbedder(appDb);
      const result = await runEval(index, readGolden(), { embed: cache.embed });
      const id = storeRun(appDb, result, trigger);
      for (const line of formatEval(result)) log(line);
      if (pin) {
        pinBaseline(appDb, id);
        log("this run is the baseline now");
      }
      const baseline = readBaseline(appDb);
      if (baseline && baseline.id !== id) {
        const { compared, flips } = compareRuns(baseline.result, result);
        log(`against the baseline (run ${baseline.id}): ${compared} questions compared, ${flips.length} changed`);
        for (const { mode, question, before, after } of flips) {
          log(`  ${mode}: ${question} (${before ?? "miss"} to ${after ?? "miss"})`);
        }
      }
      log(`query vectors: ${cache.hits()} from the cache, ${cache.misses()} embedded`);
    } finally {
      appDb.close();
    }
  } finally {
    index.close();
  }
}
