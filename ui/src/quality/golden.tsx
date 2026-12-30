// The golden set: a form to add a question, what AI tools proposed, and every question with its last place.
import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import type { NewQuestion, ProposalView, QuestionView, ShelfView } from "../../../src/app/contract.ts";
import { Badge, Button, Card, Empty, Failed, Field, Icon, Query, Time, toast } from "../kit/index.tsx";
import { plural } from "../lib/format.ts";
import { api, href, refresh, useApi } from "../state.ts";
import { useNames } from "./shared.tsx";

const ORIGINS = { typed: "Typed", search: "Saved from Search", proposed: "Proposed by an AI tool" };

export function Golden() {
  const shelves = useApi<ShelfView[]>("/api/shelves");
  return (
    <>
      <Card title="Add a question">
        <Query query={shelves}>{(all) => <AddForm shelves={all} />}</Query>
      </Card>
      <Proposals />
      <Questions />
    </>
  );
}

function AddForm({ shelves }: { shelves: ShelfView[] }) {
  const [question, setQuestion] = useState("");
  const [book, setBook] = useState("");
  const [heading, setHeading] = useState("");
  const add = useMutation({
    mutationFn: (input: NewQuestion) => api.post<QuestionView>("/api/questions", input),
    onSuccess: () => {
      toast("The question was added.", "ok");
      setQuestion("");
      setHeading("");
      void refresh("/api/questions");
    },
    onError: () => toast("The question was not added.", "crit"),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    add.mutate({ question: question.trim(), book, heading: heading.trim() || undefined, origin: "typed" });
  };
  return (
    <form className="quality-stack" onSubmit={submit}>
      <Field label="Question">
        <input className="input" name="question" required value={question} onChange={(e) => setQuestion(e.target.value)} />
      </Field>
      <div className="grid-2">
        <Field label="Source">
          <select className="select" name="book" required value={book} onChange={(e) => setBook(e.target.value)}>
            <option value="">Choose a source</option>
            {shelves.map((shelf) => (
              <optgroup key={shelf.id} label={shelf.title}>
                {shelf.sources.map((source) => (
                  <option key={source.slug} value={source.slug}>
                    {source.shortTitle || source.title}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </Field>
        <Field label="Heading (optional)" help="Words of the chapter title where the answer is.">
          <input className="input" name="heading" value={heading} onChange={(e) => setHeading(e.target.value)} />
        </Field>
      </div>
      <div className="row">
        <Button type="submit" variant="primary" icon="plus" busy={add.isPending}>
          Add the question
        </Button>
      </div>
      {add.error && <Failed error={add.error} />}
    </form>
  );
}

function Proposals() {
  const proposals = useApi<ProposalView[]>("/api/proposals?state=proposed");
  return (
    <Card title="Proposed by AI tools">
      <Query query={proposals}>
        {(rows) =>
          rows.length === 0 ? (
            <p className="muted">
              AI tools can propose a question when the setting allows it.{" "}
              <a href={href("settings", ["privacy"])}>Open the privacy settings</a>
            </p>
          ) : (
            <ul className="quality-list quality-proposals">
              {rows.map((proposal) => (
                <Proposal key={proposal.id} proposal={proposal} />
              ))}
            </ul>
          )
        }
      </Query>
    </Card>
  );
}

function Proposal({ proposal }: { proposal: ProposalView }) {
  const names = useNames();
  const [rejecting, setRejecting] = useState(false);
  const act = useMutation({
    mutationFn: (what: "approve" | "reject") => api.post<ProposalView>(`/api/proposals/${proposal.id}/${what}`),
    onSuccess: (_, what) => {
      toast(what === "approve" ? "The question is now in the golden set." : "The proposal was rejected.", "ok");
      void refresh("/api/proposals");
      void refresh("/api/questions");
    },
    onError: (error) => toast(error.message, "crit"),
  });
  const busy = (what: "approve" | "reject") => act.isPending && act.variables === what;
  return (
    <li className="col">
      <span className="muted small">
        <Time iso={proposal.at} />, from {proposal.clientName ?? "a program with no name"}
      </span>
      <span className="strong">{proposal.question}</span>
      <span className="small">
        {names.source(proposal.book)}
        {proposal.heading && `, under the heading "${proposal.heading}"`}
      </span>
      {proposal.note && <span className="muted small">{proposal.note}</span>}
      {rejecting ? (
        <div className="row" role="group" aria-label="Reject this proposal">
          <span>A rejected proposal cannot come back. Do you want to reject it?</span>
          <Button small variant="danger" autoFocus busy={busy("reject")} onClick={() => act.mutate("reject")}>
            Reject it
          </Button>
          <Button small variant="ghost" onClick={() => setRejecting(false)}>
            Keep it
          </Button>
        </div>
      ) : (
        <div className="row">
          <Button small icon="check" busy={busy("approve")} onClick={() => act.mutate("approve")}>
            Approve
          </Button>
          <Button small onClick={() => setRejecting(true)}>
            Reject
          </Button>
        </div>
      )}
    </li>
  );
}

function Questions() {
  const questions = useApi<QuestionView[]>("/api/questions");
  const names = useNames();
  const [filter, setFilter] = useState("");
  return (
    <Card title="The golden set" flush>
      <Query query={questions}>
        {(rows) => {
          if (!rows.length) {
            return <Empty title="No question is saved yet.">Add the first one with the form above.</Empty>;
          }
          const wanted = filter.trim().toLowerCase();
          const shown = rows.filter((row) =>
            [row.question, row.book, names.source(row.book), names.fullTitle(row.book)].some((text) =>
              text.toLowerCase().includes(wanted),
            ),
          );
          const counted = rows.filter((row) => row.counts).length;
          return (
            <>
              <div className="quality-note quality-stack">
                <p>
                  {plural(rows.length, "question")}, {counted} of them counted.
                </p>
                <Field label="Filter by the words of the question or the source">
                  <input className="input" type="search" value={filter} onChange={(e) => setFilter(e.target.value)} />
                </Field>
              </div>
              {shown.length === 0 ? (
                <p className="quality-note muted">No question matches this filter.</p>
              ) : (
                <div className="table-scroll">
                  <table className="table" aria-label="Golden questions">
                    <thead>
                      <tr>
                        <th className="quality-question">Question</th>
                        <th>Source</th>
                        <th>Heading</th>
                        <th>Came from</th>
                        <th>Last run, hybrid</th>
                        <th>Last run, vector</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((row) => (
                        <tr key={`${row.book}\n${row.question}`}>
                          <td>
                            <span className="quality-break">{row.question}</span>
                            {!row.counts && (
                              <span className="quality-uncounted muted small">
                                <Icon name="info" size={14} />
                                Does not count yet: its source is not in the library
                              </span>
                            )}
                          </td>
                          <td className="quality-break">{names.source(row.book)}</td>
                          <td className="quality-break">{row.heading ?? <span className="muted">None</span>}</td>
                          <td>{row.origin ? ORIGINS[row.origin] : <span className="muted">Not recorded</span>}</td>
                          <td>
                            <Place last={row.last} mode="hybrid" />
                          </td>
                          <td>
                            <Place last={row.last} mode="vector" />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          );
        }}
      </Query>
    </Card>
  );
}

function Place({ last, mode }: { last: QuestionView["last"]; mode: "hybrid" | "vector" }) {
  if (!last) return <span className="muted">Not in the last run</span>;
  const rank = last[mode];
  if (rank === null) return <Badge tone="crit">Not found</Badge>;
  return rank > 5 ? <Badge tone="warn">Place {rank}</Badge> : <span>Place {rank}</span>;
}
