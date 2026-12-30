// The last run against the pinned baseline, the same by shelf, the history of the runs and their list.
import { useMutation } from "@tanstack/react-query";
import { Fragment, useRef, useState, type ReactNode } from "react";
import type { LibrarySummary, RunComparison, RunDetail, RunSummary } from "../../../src/app/contract.ts";
import { Badge, Button, Card, Empty, Icon, Lines, Query, Stat, Time, toast } from "../kit/index.tsx";
import { formatNumber, formatPercent, percentOf, plural } from "../lib/format.ts";
import { api, refresh, useApi } from "../state.ts";
import { countOf, FlipList, latestRun, useNames } from "./shared.tsx";

const TRIGGERS: Record<string, string> = { app: "This app", manual: "The command line" };

export function Scoreboard({ runButton }: { runButton: ReactNode }) {
  const runs = useApi<RunSummary[]>("/api/evals");
  const library = useApi<LibrarySummary>("/api/library");
  return (
    <Query query={runs}>
      {(all) =>
        all.length === 0 ? (
          <Empty title="No eval has run yet." action={runButton}>
            An eval asks the library every golden question and counts how often the right passage comes back.
          </Empty>
        ) : (
          <Query query={library}>
            {({ lastRun, baseline }) => {
              const last = lastRun ?? latestRun(all);
              return (
                <>
                  <Hero run={last} baseline={baseline} />
                  <Tiles run={last} />
                  <ByShelf runId={last.id} />
                  <History runs={all} />
                  <Runs runs={all} baseline={baseline} />
                </>
              );
            }}
          </Query>
        )
      }
    </Query>
  );
}

function Hero({ run, baseline }: { run: RunSummary; baseline: RunSummary | null }) {
  const { recall5, total } = run.hybrid;
  return (
    <Card title="Found in the first five, hybrid search">
      <div className="quality-hero">
        <p className="quality-figure">
          <span className="quality-count">{countOf(recall5, total)}</span>
          <span className="quality-share">{formatPercent(recall5, total)}</span>
        </p>
        <Change run={run} baseline={baseline} />
        <p className="help">With {plural(total, "question")}, a change of 1 or 2 questions can be chance.</p>
      </div>
    </Card>
  );
}

function Change({ run, baseline }: { run: RunSummary; baseline: RunSummary | null }) {
  const diff = baseline ? run.hybrid.recall5 - baseline.hybrid.recall5 : 0;
  const dir = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
  let words = "the same as the baseline";
  if (!baseline) words = "No baseline is pinned yet.";
  else if (baseline.id === run.id) words = "This run is the baseline.";
  else if (diff > 0) words = `${formatNumber(diff)} more than the baseline`;
  else if (diff < 0) words = `${formatNumber(-diff)} fewer than the baseline`;
  // A difference in counts means less when the two runs asked a different number of questions.
  const other = baseline && baseline.hybrid.total !== run.hybrid.total ? baseline.hybrid.total : null;
  return (
    <p className="stat-delta" data-dir={dir}>
      <Icon name={dir === "flat" ? "flat" : `arrow-${dir}`} />
      <span>
        {words}
        {other !== null && `, which counted ${plural(other, "question")}`}
      </span>
    </p>
  );
}

function Tiles({ run }: { run: RunSummary }) {
  const { hybrid, vector } = run;
  return (
    <div className="grid-3">
      <Stat
        label="Found first (hybrid)"
        value={countOf(hybrid.hit1, hybrid.total)}
        note={formatPercent(hybrid.hit1, hybrid.total)}
      />
      <Stat label="MRR@5 (hybrid)" value={hybrid.mrr5.toFixed(2)} note="From 0 to 1, and higher is better." />
      <Stat
        label="Found in the first five, vector search alone"
        value={countOf(vector.recall5, vector.total)}
        note={formatPercent(vector.recall5, vector.total)}
      />
    </div>
  );
}

function ByShelf({ runId }: { runId: number }) {
  const detail = useApi<RunDetail>(`/api/evals/${runId}`);
  const names = useNames();
  return (
    <Card title="By shelf" flush>
      <Query query={detail}>
        {(run) => (
          <>
            <div className="table-scroll">
              <table className="table" aria-label="The last run by shelf">
                <thead>
                  <tr>
                    <th>Shelf</th>
                    <th className="num">Questions</th>
                    <th className="num">Found first</th>
                    <th>Found in the first five</th>
                    <th className="num">MRR@5</th>
                    <th className="num">Vector: in the first five</th>
                  </tr>
                </thead>
                <tbody>
                  {run.shelves.map(({ shelfId, hybrid, vector }) => (
                    <tr key={shelfId}>
                      <td className="strong">{names.shelf(shelfId)}</td>
                      <td className="num">{formatNumber(hybrid.total)}</td>
                      <td className="num">{countOf(hybrid.hit1, hybrid.total)}</td>
                      <td>
                        <span className="quality-bar" aria-hidden="true">
                          <span style={{ width: `${percentOf(hybrid.recall5, hybrid.total)}%` }} />
                        </span>
                        {countOf(hybrid.recall5, hybrid.total)}
                      </td>
                      <td className="num">{hybrid.mrr5.toFixed(2)}</td>
                      <td className="num">{countOf(vector.recall5, vector.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="quality-note help">
              {plural(run.counted, "question")} counted, {formatNumber(run.notCounted)} left out because{" "}
              {run.notCounted === 1 ? "its" : "their"} source is not in the library.
            </p>
          </>
        )}
      </Query>
    </Card>
  );
}

const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

function History({ runs }: { runs: RunSummary[] }) {
  const recent = [...runs].sort((a, b) => a.id - b.id).slice(-12);
  const days = recent.map((run) => dayOf(run.at));
  // Two runs of one day get their numbers too, so each point has its own label.
  const labels = days.map((day, i) => (days.indexOf(day) === days.lastIndexOf(day) ? day : `${day} #${recent[i]!.id}`));
  const shares = (mode: "hybrid" | "vector") =>
    recent.map((run) => (run[mode].total ? percentOf(run[mode].recall5, run[mode].total) : null));
  return (
    <Card title="History">
      <Lines
        label="Share found in the first five, last 12 runs"
        x={labels}
        series={[
          { name: "Hybrid", values: shares("hybrid") },
          { name: "Vector", values: shares("vector") },
        ]}
        yMax={100}
        unit="%"
      />
    </Card>
  );
}

function Runs({ runs, baseline }: { runs: RunSummary[]; baseline: RunSummary | null }) {
  return (
    <Card title="All runs" flush>
      <div className="table-scroll">
        <table className="table" aria-label="Eval runs, newest first">
          <thead>
            <tr>
              <th>Run</th>
              <th>When</th>
              <th>Started by</th>
              <th className="num">Hybrid, in the first five</th>
              <th className="num">Vector, in the first five</th>
              <th>Baseline</th>
            </tr>
          </thead>
          <tbody>
            {[...runs]
              .sort((a, b) => b.id - a.id)
              .map((run) => (
                <Run key={run.id} run={run} baseline={baseline} />
              ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Run({ run, baseline }: { run: RunSummary; baseline: RunSummary | null }) {
  const [open, setOpen] = useState<"pin" | "compare" | null>(null);
  const actions = useRef<HTMLDivElement>(null);
  const pin = useMutation({
    mutationFn: () => api.post<RunSummary>(`/api/evals/${run.id}/pin`),
    onSuccess: () => {
      toast(`Run ${run.id} is now the baseline.`, "ok");
      setOpen(null);
      void refresh("/api/evals");
      void refresh("/api/library");
    },
    onError: (error) => toast(error.message, "crit"),
  });
  const cancel = () => {
    setOpen(null);
    actions.current?.querySelector("button")?.focus();
  };
  return (
    <Fragment>
      <tr data-run={run.id}>
        <td>{run.id}</td>
        <td>
          <Time iso={run.at} />
        </td>
        <td>{TRIGGERS[run.trigger] ?? run.trigger}</td>
        <td className="num">{countOf(run.hybrid.recall5, run.hybrid.total)}</td>
        <td className="num">{countOf(run.vector.recall5, run.vector.total)}</td>
        <td>
          {run.pinned ? (
            <Badge tone="info" icon="check">
              Baseline
            </Badge>
          ) : (
            <div className="row" ref={actions}>
              <Button small aria-expanded={open === "pin"} onClick={() => setOpen("pin")}>
                Pin as baseline
              </Button>
              {baseline && (
                <Button small aria-expanded={open === "compare"} onClick={() => setOpen(open === "compare" ? null : "compare")}>
                  Compare with the baseline
                </Button>
              )}
            </div>
          )}
        </td>
      </tr>
      {open === "pin" && !run.pinned && (
        <tr>
          <td colSpan={6}>
            <div className="row" role="group" aria-label={`Pin run ${run.id} as the baseline`}>
              <span>The guard compares against the baseline. Do you want to pin run {run.id} as the baseline?</span>
              <Button small variant="primary" autoFocus busy={pin.isPending} onClick={() => pin.mutate()}>
                Pin this run
              </Button>
              <Button small variant="ghost" onClick={cancel}>
                Cancel
              </Button>
            </div>
          </td>
        </tr>
      )}
      {open === "compare" && !run.pinned && baseline && (
        <tr>
          <td colSpan={6}>
            <Comparison before={baseline.id} after={run.id} />
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function Comparison({ before, after }: { before: number; after: number }) {
  const comparison = useApi<RunComparison>(`/api/evals/compare?before=${before}&after=${after}`);
  return (
    <Query query={comparison}>
      {({ compared, flips }) => (
        <div className="col">
          <p className="muted">
            {plural(compared, "question")} {compared === 1 ? "was" : "were"} compared with run {before}, the baseline.
          </p>
          <FlipList flips={flips} />
        </div>
      )}
    </Query>
  );
}
