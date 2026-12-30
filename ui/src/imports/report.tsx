// What the chunk stage says about a text: after a dry run, and in the review of a job.
import type { DryRunRunView, QualityReportView } from "../../../src/app/contract.ts";
import { Badge, Bars, Stat } from "../kit/index.tsx";
import { formatDuration, formatNumber, plural } from "../lib/format.ts";
import { dryRunNotes, reportNotes, type Note } from "./words.ts";

const WORDS = { ok: "Fine", warn: "Check", info: "Note", crit: "Block", run: "Running", idle: "Waiting" };

function Notes({ items }: { items: Note[] }) {
  const shown: Note[] = items.length ? items : [{ tone: "ok", text: "Nothing needs your attention." }];
  return (
    <ul className="imports-list" aria-label="What to know">
      {shown.map((note) => (
        <li key={note.text} className="imports-note">
          <Badge tone={note.tone}>{WORDS[note.tone]}</Badge>
          <span className="imports-wrap">{note.text}</span>
        </li>
      ))}
    </ul>
  );
}

function Tiles({ report }: { report: QualityReportView }) {
  return (
    <>
      <div className="grid-4">
        <Stat label="Chunks" value={formatNumber(report.chunks)} />
        <Stat label="Average tokens" value={formatNumber(Math.round(report.tokens.average))} />
        <Stat label="Largest chunk" value={plural(report.tokens.max, "token")} />
        <Stat label="Estimated time to embed" value={formatDuration(report.estimatedEmbedSeconds * 1000)} />
      </div>
      <p className="hint">A chunk is one passage that a search can return. A token is a word or a piece of a word.</p>
    </>
  );
}

// The counts by heading level, as bars in the order of the levels.
function levelBins(counts: Record<string, number>) {
  return Object.entries(counts)
    .filter(([, value]) => value > 0)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([level, value]) => ({ label: level === "0" ? "No heading" : `Level ${level}`, value }));
}

export function DryRunResult({ run }: { run: DryRunRunView }) {
  const { structure } = run;
  return (
    <div className="col gap-16">
      <Tiles report={run.report} />
      <Bars label="Headings by level" unit="headings" bins={levelBins(structure.headings)} />
      <p>
        The text has {plural(structure.words, "word")} and {plural(structure.headingsTotal, "heading")}. The longest run of words with no
        heading has {plural(structure.longestRunWords, "word")}.
      </p>
      <Notes items={dryRunNotes(run)} />
    </div>
  );
}

export function ChunkReport({ report }: { report: QualityReportView }) {
  return (
    <div className="col gap-16">
      <Tiles report={report} />
      <Bars label="Chunks by heading depth" unit="chunks" bins={levelBins(report.headingDepth)} />
      <Notes items={reportNotes(report)} />
    </div>
  );
}
