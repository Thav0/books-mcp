// The quality routes: the eval runs and the baseline, the golden questions and the proposals, the guard
// queries, the snapshots and the experiments. None of them returns the text of a passage.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import { z } from "zod";
import { readCatalog, shelfOf } from "../../catalog.ts";
import type { Db } from "../../db.ts";
import { DATA_SNAPSHOTS } from "../../paths.ts";
import {
  compareRuns,
  identitiesOf,
  listRunMetrics,
  listRuns,
  type ModeResult,
  pinBaseline,
  readRun,
  type StoredRun,
} from "../../quality/eval.ts";
import { listExperiments, readExperiment, type Experiment } from "../../quality/experiment.ts";
import {
  addGoldenQuestion,
  approveProposal,
  listProposals,
  readGolden,
  readGuardQueries,
  rejectProposal,
  type Proposal,
} from "../../quality/golden.ts";
import { diffSnapshots, type SnapshotItem } from "../../quality/snapshot.ts";
import { ApiFailure, withIndex, type AppContext } from "../context.ts";
import type { RunSummary } from "../contract/common.ts";
import type {
  EvalEventData,
  EvalStarted,
  ExperimentView,
  GuardQueriesView,
  ProposalView,
  QuestionView,
  RunComparison,
  RunDetail,
  RunModeResult,
  SnapshotDiffView,
  SnapshotFile,
} from "../contract/quality.ts";
import { runCli } from "../run-cli.ts";
import { metricsViewOf, runSummaryOf, runSummaryOfStored } from "../views.ts";

// Letters, digits, dots, hyphens and underscores, and never two dots in a row, so a name stays in its folder.
const SNAPSHOT_NAME = /^(?!.*\.\.)[A-Za-z0-9._-]+$/;
const snapshotName = z.string().regex(SNAPSHOT_NAME, "a snapshot name has only letters, digits, dots, - and _");
const snapshotQuery = z.object({ before: snapshotName, after: snapshotName });
const compareQuery = z.object({ before: z.string(), after: z.string() });
const proposalQuery = z.object({ state: z.enum(["proposed", "approved", "rejected"]).optional() });
const newQuestion = z.object({
  question: z.string(),
  book: z.string(),
  heading: z.string().optional(),
  origin: z.enum(["typed", "search"]),
});

// A text that is no number names nothing, like a number that no row holds.
const idOf = (text: string) => (/^[1-9]\d*$/.test(text) ? Number(text) : null);

function storedRun(appDb: Db, text: string): StoredRun {
  const id = idOf(text);
  const run = id === null ? null : readRun(appDb, id);
  if (!run) throw new ApiFailure(404, "not-found", `There is no eval run ${text}.`);
  return run;
}

const modeOf = ({ rank, verdict, top }: ModeResult): RunModeResult => ({ rank, verdict, top });

function runDetailOf(run: StoredRun): RunDetail {
  const { changeId, questionsSha256, counted, notCounted, results, metrics } = run.result;
  return {
    ...runSummaryOfStored(run),
    model: run.model,
    dtype: run.dtype,
    changeId,
    questionsSha256,
    counted,
    notCounted,
    shelves: Object.keys(metrics.hybrid.shelves).map((shelfId) => ({
      shelfId,
      hybrid: metricsViewOf(metrics.hybrid.shelves[shelfId]!),
      vector: metricsViewOf(metrics.vector.shelves[shelfId]!),
    })),
    questions: results.map(({ golden, shelf, modes }) => ({
      question: golden.question,
      book: golden.book,
      heading: golden.heading ?? null,
      shelfId: shelf,
      hybrid: modeOf(modes.hybrid),
      vector: modeOf(modes.vector),
    })),
  };
}

// The questions of the file in its order, each with its ranks in the newest run.
function questionViews(appDb: Db): QuestionView[] {
  const catalog = withIndex(readCatalog);
  const [newest] = listRuns(appDb);
  const results = newest ? readRun(appDb, newest.id)!.result.results : [];
  const ran = identitiesOf(results.map((entry) => entry.golden));
  const ranks = new Map(
    results.map(({ modes }, i) => [ran[i]!, { hybrid: modes.hybrid.rank, vector: modes.vector.rank }]),
  );
  const golden = readGolden();
  const asked = identitiesOf(golden);
  return golden.map(({ question, book, heading, origin }, i) => ({
    question,
    book,
    heading: heading ?? null,
    origin: origin ?? null,
    counts: shelfOf(catalog, book) !== undefined,
    last: ranks.get(asked[i]!) ?? null,
  }));
}

function proposalOf(appDb: Db, text: string): Proposal {
  const id = idOf(text);
  const proposal = listProposals(appDb).find((candidate) => candidate.id === id);
  if (!proposal) throw new ApiFailure(404, "not-found", `There is no proposal ${text}.`);
  return proposal;
}

// The snapshot files of the library, the newest first. A file whose name the diff would refuse is left out.
function snapshotFiles(): SnapshotFile[] {
  if (!existsSync(DATA_SNAPSHOTS)) return [];
  return readdirSync(DATA_SNAPSHOTS)
    .flatMap((file) => {
      const name = file.slice(0, -".json".length);
      if (!file.endsWith(".json") || !SNAPSHOT_NAME.test(name)) return [];
      const { size, mtime } = statSync(join(DATA_SNAPSHOTS, file));
      return [{ name, bytes: size, savedAt: mtime.toISOString() }];
    })
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

function snapshotItems(name: string): SnapshotItem[] {
  const file = join(DATA_SNAPSHOTS, `${name}.json`);
  if (!existsSync(file)) throw new ApiFailure(404, "not-found", `There is no snapshot named ${name}.`);
  return JSON.parse(readFileSync(file, "utf8")) as SnapshotItem[];
}

// The chunk file of a source is a path of the library, so it stays behind.
const experimentView = ({ sources, ...experiment }: Experiment): ExperimentView => ({
  ...experiment,
  sources: sources.map(({ slug, chunksBefore, chunksAfter, reused, embedded }) => ({
    slug,
    chunksBefore,
    chunksAfter,
    reused,
    embedded,
  })),
});

export function registerQualityRoutes(api: Hono, ctx: AppContext): void {
  let running = false; // Only one eval of this app runs at a time.

  const report = (state: EvalEventData["state"], runId: number | null, message: string | null) =>
    ctx.events.publish({ type: "eval", key: "eval", data: { state, runId, message } satisfies EvalEventData }, { sticky: true });

  // The eval loads the model, so it runs in a process of its own and the app stays small.
  async function evaluate(): Promise<void> {
    try {
      report("running", null, null);
      const { code, stderr } = await runCli(["eval", "--trigger", "app"]);
      if (code !== 0) return report("failed", null, stderr.at(-1) ?? "The eval stopped with no message.");
      report("done", listRuns(ctx.appDb).find((run) => run.trigger === "app")?.id ?? null, null);
    } catch (error) {
      report("failed", null, (error as Error).message);
    } finally {
      running = false;
    }
  }

  api.get("/api/evals", (c) => c.json(listRunMetrics(ctx.appDb).map(runSummaryOf) satisfies RunSummary[]));
  api.post("/api/evals", (c) => {
    if (running) throw new ApiFailure(409, "busy", "An eval is running already. Wait for it to end.");
    running = true;
    void evaluate();
    return c.json({ started: true } satisfies EvalStarted, 202);
  });
  // This one comes before the route with an id, which would read `compare` as an id.
  api.get("/api/evals/compare", (c) => {
    const { before, after } = compareQuery.parse(c.req.query());
    const earlier = storedRun(ctx.appDb, before).result;
    const later = storedRun(ctx.appDb, after).result;
    return c.json(compareRuns(earlier, later) satisfies RunComparison);
  });
  api.get("/api/evals/:id", (c) => c.json(runDetailOf(storedRun(ctx.appDb, c.req.param("id"))) satisfies RunDetail));
  api.post("/api/evals/:id/pin", (c) => {
    const { id } = storedRun(ctx.appDb, c.req.param("id"));
    pinBaseline(ctx.appDb, id);
    return c.json(runSummaryOfStored(readRun(ctx.appDb, id)!) satisfies RunSummary);
  });

  api.get("/api/questions", (c) => c.json(questionViews(ctx.appDb) satisfies QuestionView[]));
  api.post("/api/questions", async (c) => {
    const input = newQuestion.parse(await c.req.json().catch(() => undefined));
    const { question, book } = addGoldenQuestion(input, withIndex(readCatalog));
    // The new line is the only one with this text and source, because a second one is refused.
    const added = questionViews(ctx.appDb).find((view) => view.question === question && view.book === book)!;
    return c.json(added satisfies QuestionView, 201);
  });

  api.get("/api/proposals", (c) => {
    // An empty state names no state.
    const { state } = proposalQuery.parse({ state: c.req.query("state") || undefined });
    return c.json(listProposals(ctx.appDb, state) satisfies ProposalView[]);
  });
  api.post("/api/proposals/:id/approve", (c) => {
    const { id } = proposalOf(ctx.appDb, c.req.param("id"));
    approveProposal(ctx.appDb, id, withIndex(readCatalog));
    return c.json(proposalOf(ctx.appDb, String(id)) satisfies ProposalView);
  });
  api.post("/api/proposals/:id/reject", (c) => {
    const { id } = proposalOf(ctx.appDb, c.req.param("id"));
    rejectProposal(ctx.appDb, id);
    return c.json(proposalOf(ctx.appDb, String(id)) satisfies ProposalView);
  });

  api.get("/api/guard-queries", (c) => {
    const rows = readGuardQueries();
    const view = withIndex(readCatalog).shelves.map(({ id, guarded }) => ({
      shelfId: id,
      guarded,
      queries: rows.filter((row) => row.shelf === id).map((row) => row.query),
    }));
    return c.json(view satisfies GuardQueriesView);
  });

  api.get("/api/snapshots", (c) => c.json(snapshotFiles() satisfies SnapshotFile[]));
  api.get("/api/snapshots/diff", (c) => {
    const names = snapshotQuery.parse(c.req.query());
    const diff = diffSnapshots(snapshotItems(names.before), snapshotItems(names.after), names);
    return c.json(diff satisfies SnapshotDiffView);
  });

  api.get("/api/experiments", (c) => c.json(listExperiments().map(experimentView) satisfies ExperimentView[]));
  api.get("/api/experiments/:id", (c) => {
    const experiment = readExperiment(c.req.param("id"));
    if (!experiment) throw new ApiFailure(404, "not-found", `There is no experiment ${c.req.param("id")}.`);
    return c.json(experimentView(experiment) satisfies ExperimentView);
  });
}
