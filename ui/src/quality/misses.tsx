// The questions of the last run whose right passage is not in the first five, one card for each.
import type { RunDetail, RunModeResult, RunQuestion, RunSummary } from "../../../src/app/contract.ts";
import { Badge, Card, Empty, Query, Seg } from "../kit/index.tsx";
import { go, href, useApi } from "../state.ts";
import { latestRun, useNames } from "./shared.tsx";

type Mode = "hybrid" | "vector";

const VERDICTS = {
  "wrong label": {
    tone: "info",
    word: "Wrong label",
    sentence: "The right passage came back, under another heading than the label names.",
  },
  "crowded out": { tone: "warn", word: "Crowded out", sentence: "Other sources of the shelf fill the first five." },
  "real miss": { tone: "crit", word: "Real miss", sentence: "The search did not find it." },
} as const satisfies Record<NonNullable<RunModeResult["verdict"]>, unknown>;

export function Misses({ mode }: { mode: Mode }) {
  const runs = useApi<RunSummary[]>("/api/evals");
  return (
    <Query query={runs}>
      {(all) =>
        all.length === 0 ? (
          <Empty title="No eval has run yet.">Run the eval, and the questions that it misses are listed here.</Empty>
        ) : (
          <LastRunMisses runId={latestRun(all).id} mode={mode} />
        )
      }
    </Query>
  );
}

function LastRunMisses({ runId, mode }: { runId: number; mode: Mode }) {
  const detail = useApi<RunDetail>(`/api/evals/${runId}`);
  return (
    <>
      <div className="row">
        <Seg
          label="Search whose misses are shown"
          items={[
            { id: "hybrid", label: "Hybrid search" },
            { id: "vector", label: "Vector search alone" },
          ]}
          value={mode}
          onChange={(next: Mode) => go("quality", ["misses"], next === "vector" ? { mode: next } : {})}
        />
      </div>
      <Query query={detail}>
        {(run) => {
          const misses = run.questions.filter((question) => (question[mode].rank ?? Infinity) > 5);
          if (!misses.length) return <Empty title="Every counted question was found in the first five." />;
          return (
            <>
              <p className="muted">
                Run {run.id} missed {misses.length} of {run.counted} counted questions.
              </p>
              {misses.map((question) => (
                <Miss key={`${question.book}\n${question.question}`} question={question} mode={mode} />
              ))}
            </>
          );
        }}
      </Query>
    </>
  );
}

function Miss({ question, mode }: { question: RunQuestion; mode: Mode }) {
  const names = useNames();
  const { verdict, top } = question[mode];
  const why = verdict ? VERDICTS[verdict] : null;
  return (
    <Card title={question.question} actions={why && <Badge tone={why.tone}>{why.word}</Badge>}>
      <div className="quality-stack">
        {why && <p>{why.sentence}</p>}
        <div className="grid-2">
          <dl className="quality-facts">
            <dt>Expected source</dt>
            <dd>
              <a href={href("item", [question.book])}>{names.source(question.book)}</a>
            </dd>
            <dt>Expected heading</dt>
            <dd>{question.heading ?? "No heading is named."}</dd>
          </dl>
          <div>
            <p className="quality-label">What came back, best first</p>
            {top.length === 0 ? (
              <p className="muted">The search returned nothing.</p>
            ) : (
              <ol className="quality-top">
                {top.map((result) => (
                  <li key={result.id}>
                    <div className="row">
                      <span className="strong">{names.source(result.book)}</span>
                      {result.book === question.book && (
                        <Badge tone="info" icon="check">
                          Expected source
                        </Badge>
                      )}
                    </div>
                    <div className="muted small">{result.headings.join(" › ") || "No heading"}</div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
