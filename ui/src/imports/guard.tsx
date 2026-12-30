// The review of a staged job: what the guard found, and the choice to promote it or to discard it.
import { useState } from "react";
import type { GuardFindingView, GuardView, JobDetail } from "../../../src/app/contract.ts";
import { Badge, Button, Card, CommandHint, DiffLists, Failed, Field, Icon, Time } from "../kit/index.tsx";
import { asSentence, formatNumber, plural } from "../lib/format.ts";
import { href } from "../state.ts";
import { ConfirmButton, type JobChange } from "./parts.tsx";
import { ChunkReport } from "./report.tsx";

const LEVELS = {
  block: { tone: "crit", word: "Block" },
  warn: { tone: "warn", word: "Warning" },
  note: { tone: "info", word: "Note" },
} as const;

function Finding({ finding }: { finding: GuardFindingView }) {
  const [open, setOpen] = useState(false);
  const { level, shelf, query, message, before, after } = finding;
  return (
    <li className="imports-finding">
      <div className="row">
        <Badge tone={LEVELS[level].tone}>{LEVELS[level].word}</Badge>
        <span className="chip">{shelf} shelf</span>
        {query === null ? null : <span className="strong imports-wrap">{query}</span>}
      </div>
      <p className="imports-wrap">{asSentence(message)}</p>
      {before && after ? (
        <>
          <div className="row">
            <Button small aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? "Hide before and after" : "Show before and after"}
            </Button>
          </div>
          {open ? <DiffLists before={before} after={after} /> : null}
        </>
      ) : null}
    </li>
  );
}

function Result({ guard }: { guard: GuardView }) {
  const { blocks, warnings, notes, compared, findings, incoming } = guard;
  return (
    <>
      <Card title="What the guard found">
        <div className="col gap-16">
          <div className="row">
            <Badge tone={blocks ? "crit" : "ok"}>{plural(blocks, "block")}</Badge>
            <Badge tone={warnings ? "warn" : "ok"}>{plural(warnings, "warning")}</Badge>
            <Badge tone="info">{plural(notes, "note")}</Badge>
          </div>
          <p>
            {formatNumber(compared.golden)} golden {compared.golden === 1 ? "question" : "questions"} and {formatNumber(compared.guardQueries)}{" "}
            guard {compared.guardQueries === 1 ? "query" : "queries"} were compared.
          </p>
          {findings.length ? (
            <ul className="imports-list" aria-label="Findings">
              {findings.map((finding, index) => (
                <Finding key={index} finding={finding} />
              ))}
            </ul>
          ) : null}
        </div>
      </Card>
      <Card title="Golden questions of this source">
        {incoming.length ? (
          <div className="table-scroll">
            <table className="table" aria-label="Golden questions of this source">
              <thead>
                <tr>
                  <th>Question</th>
                  <th>Rank</th>
                  <th>Verdict</th>
                </tr>
              </thead>
              <tbody>
                {incoming.map((row) => (
                  <tr key={row.question}>
                    <td className="imports-wrap">{row.question}</td>
                    <td>{row.rank ?? "not found"}</td>
                    <td>{row.verdict ?? "no problem"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>
            This source has no golden question yet. Add some on the <a href={href("quality", ["golden"])}>Quality page</a>.
          </p>
        )}
        <p className="hint">A golden question has a known right answer, so a later change that loses it is seen.</p>
      </Card>
    </>
  );
}

export function GuardPanel({ job, change }: { job: JobDetail; change: JobChange }) {
  const [note, setNote] = useState("");
  const { guard, report, acceptances } = job;
  const needsNote = guard !== null && guard.blocks + guard.warnings > 0;
  const running = change.isPending ? change.variables.path : null;
  const promote = () =>
    change.mutate({
      path: "promote",
      body: needsNote ? { accept: note.trim() } : {},
      done: `"${job.title}" is live on the ${job.shelfId} shelf.`,
    });
  return (
    <div className="col gap-16">
      <div className="banner" data-tone="warn">
        <Icon name="lock" />
        <strong>Staged. Your AI tools do not see this source yet.</strong>
      </div>
      {guard ? (
        <Result guard={guard} />
      ) : (
        <CommandHint command={`node src/cli.ts guard ${job.id}`}>The guard result is not here. Run it again from the command line.</CommandHint>
      )}
      {report ? (
        <details className="card imports-fold">
          <summary>Chunk report</summary>
          <div className="card-body">
            <ChunkReport report={report} />
          </div>
        </details>
      ) : null}
      <Card title="Decide">
        <div className="col gap-16">
          {acceptances.map((acceptance) => (
            <p key={acceptance.at} className="imports-wrap">
              You accepted this <Time iso={acceptance.at} />: {acceptance.note}
            </p>
          ))}
          {needsNote ? (
            <Field label="Why do you accept this?" help="A block or a warning needs a note. It is kept with the import.">
              <input className="input" value={note} required onChange={(event) => setNote(event.target.value)} />
            </Field>
          ) : null}
          <div className="row">
            {guard ? (
              <Button variant="primary" busy={running === "promote"} disabled={change.isPending || (needsNote && !note.trim())} onClick={promote}>
                {needsNote ? "Accept and promote" : "Promote"}
              </Button>
            ) : null}
            <ConfirmButton
              label="Discard"
              question="Discard this import? The staged text and its vectors are removed."
              yes="Yes, discard it"
              busy={running === "discard"}
              disabled={change.isPending}
              onYes={() => change.mutate({ path: "discard", done: "The import was discarded." })}
            />
          </div>
          {change.error ? <Failed error={change.error} /> : null}
        </div>
      </Card>
    </div>
  );
}
