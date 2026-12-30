// The experiments that ran, one card each: what changed, what it did to the metrics and to which sources.
import type { ExperimentView } from "../../../src/app/contract.ts";
import { Badge, Card, CommandHint, Empty, Query, Time } from "../kit/index.tsx";
import { formatDuration, formatNumber, plural } from "../lib/format.ts";
import { useApi } from "../state.ts";
import { countOf, FlipList, useNames } from "./shared.tsx";

const STATES = {
  ready: { tone: "info", word: "Ready" },
  promoting: { tone: "run", word: "Promoting" },
  promoted: { tone: "ok", word: "Promoted" },
  discarded: { tone: "idle", word: "Discarded" },
  stale: { tone: "warn", word: "Stale" },
} as const;

type Totals = ExperimentView["comparison"]["metrics"]["before"]["hybrid"]["all"];

const MEASURES: { label: string; say: (totals: Totals) => string }[] = [
  { label: "Found first", say: ({ hit1, total }) => countOf(hit1, total) },
  { label: "Found in the first five", say: ({ recall5, total }) => countOf(recall5, total) },
  { label: "MRR@5", say: ({ reciprocalSum, total }) => (total ? reciprocalSum / total : 0).toFixed(2) },
];

export function Experiments() {
  const experiments = useApi<ExperimentView[]>("/api/experiments");
  const hint = (
    <CommandHint command="node src/cli.ts experiment run merge-small-chunks">
      Run an experiment from the command line.
    </CommandHint>
  );
  return (
    <Query query={experiments}>
      {(all) =>
        all.length === 0 ? (
          <Empty title="No experiment has run yet." action={hint}>
            An experiment tries one change on a copy of the index and measures it with your golden questions.
          </Empty>
        ) : (
          <>
            {all.map((experiment) => (
              <Experiment key={experiment.id} experiment={experiment} />
            ))}
            {hint}
          </>
        )
      }
    </Query>
  );
}

function Experiment({ experiment }: { experiment: ExperimentView }) {
  const names = useNames();
  const { setting, state, at, ms, sources, comparison } = experiment;
  const { before, after } = comparison.metrics;
  return (
    <Card
      title={`Merge chunks under ${setting.minTokens} tokens into their neighbour`}
      actions={<Badge tone={STATES[state].tone}>{STATES[state].word}</Badge>}
    >
      <div className="quality-stack">
        <p className="muted">
          Ran <Time iso={at} /> and took {formatDuration(ms)}. The library had{" "}
          {plural(comparison.chunks.before, "chunk")}, and the copy has {formatNumber(comparison.chunks.after)}.
        </p>
        {state === "stale" && <p>The library changed since this experiment ran, so its numbers are old.</p>}
        <div className="table-scroll">
          <table className="table" aria-label="Metrics before and after">
            <thead>
              <tr>
                <th>Measure</th>
                <th className="num">Hybrid before</th>
                <th className="num">Hybrid after</th>
                <th className="num">Vector before</th>
                <th className="num">Vector after</th>
              </tr>
            </thead>
            <tbody>
              {MEASURES.map(({ label, say }) => (
                <tr key={label}>
                  <td>{label}</td>
                  <td className="num">{say(before.hybrid.all)}</td>
                  <td className="num">{say(after.hybrid.all)}</td>
                  <td className="num">{say(before.vector.all)}</td>
                  <td className="num">{say(after.vector.all)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <h3 className="quality-heading">
          Questions that changed place, of {plural(comparison.compared, "compared question")}
        </h3>
        <FlipList flips={comparison.flips} />
        <h3 className="quality-heading">Sources that it touched</h3>
        {sources.length === 0 ? (
          <p className="muted">It touched no source.</p>
        ) : (
          <div className="table-scroll">
            <table className="table" aria-label="Sources that the experiment touched">
              <thead>
                <tr>
                  <th>Source</th>
                  <th className="num">Chunks before</th>
                  <th className="num">Chunks after</th>
                  <th className="num">Embedded again</th>
                </tr>
              </thead>
              <tbody>
                {sources.map((source) => (
                  <tr key={source.slug}>
                    <td>{names.source(source.slug)}</td>
                    <td className="num">{formatNumber(source.chunksBefore)}</td>
                    <td className="num">{formatNumber(source.chunksAfter)}</td>
                    <td className="num">{formatNumber(source.embedded)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}
