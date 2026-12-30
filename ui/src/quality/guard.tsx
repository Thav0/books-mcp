// The guard: the saved searches of each shelf, the snapshots of their results and what moved between two.
import { useState } from "react";
import type { GuardQueriesView, SnapshotDiffView, SnapshotFile } from "../../../src/app/contract.ts";
import { Badge, Button, Card, CommandHint, DiffLists, Empty, Field, Query, Time } from "../kit/index.tsx";
import { formatBytes, formatNumber, plural } from "../lib/format.ts";
import { useApi } from "../state.ts";
import { useNames } from "./shared.tsx";

const queryWords = (count: number) => (count === 1 ? "1 query" : `${formatNumber(count)} queries`);

export function Guard() {
  return (
    <>
      <Shelves />
      <Snapshots />
    </>
  );
}

function Shelves() {
  const queries = useApi<GuardQueriesView>("/api/guard-queries");
  const names = useNames();
  return (
    <Query query={queries}>
      {(shelves) =>
        shelves.length === 0 ? (
          <Empty title="The library has no shelf yet.">Import a first source, and its shelf shows here.</Empty>
        ) : (
          <div className="grid-3">
            {shelves.map((shelf) => (
              <Card
                key={shelf.shelfId}
                title={names.shelf(shelf.shelfId)}
                actions={
                  <Badge tone={shelf.guarded ? "ok" : "idle"} icon={shelf.guarded ? "lock" : "info"}>
                    {shelf.guarded ? "Guarded" : "Not guarded"}
                  </Badge>
                }
              >
                <p>{queryWords(shelf.queries.length)}</p>
                {shelf.queries.length > 0 && (
                  <details>
                    <summary>Show the queries</summary>
                    <ul className="quality-queries">
                      {shelf.queries.map((query, i) => (
                        <li key={i}>{query}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </Card>
            ))}
          </div>
        )
      }
    </Query>
  );
}

function Snapshots() {
  const snapshots = useApi<SnapshotFile[]>("/api/snapshots");
  return (
    <Query query={snapshots}>
      {(files) => (
        <>
          <Card title="Snapshots" flush>
            {files.length > 0 && (
              <div className="table-scroll">
                <table className="table" aria-label="Saved snapshots">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th className="num">Size</th>
                      <th>Saved</th>
                    </tr>
                  </thead>
                  <tbody>
                    {files.map((file) => (
                      <tr key={file.name}>
                        <td className="mono">{file.name}</td>
                        <td className="num">{formatBytes(file.bytes)}</td>
                        <td>
                          <Time iso={file.savedAt} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {files.length < 2 && (
              <div className="quality-note quality-stack">
                <p>A comparison needs two snapshots, and this library has {files.length}.</p>
                <CommandHint command="node src/snapshot.ts save <name>">
                  Save a snapshot from the command line.
                </CommandHint>
              </div>
            )}
          </Card>
          {files.length >= 2 && <Compare files={files} />}
        </>
      )}
    </Query>
  );
}

// The list is newest first, so the two selects start at the last two snapshots.
function Compare({ files }: { files: SnapshotFile[] }) {
  const [before, setBefore] = useState(files[1]!.name);
  const [after, setAfter] = useState(files[0]!.name);
  const [asked, setAsked] = useState<string | null>(null);
  const diff = useApi<SnapshotDiffView>(asked);
  const path = `/api/snapshots/diff?before=${encodeURIComponent(before)}&after=${encodeURIComponent(after)}`;
  const options = files.map((file) => (
    <option key={file.name} value={file.name}>
      {file.name}
    </option>
  ));
  return (
    <>
      <Card title="Compare two snapshots">
        <div className="quality-compare">
          <Field label="Before">
            <select className="select" value={before} onChange={(e) => setBefore(e.target.value)}>
              {options}
            </select>
          </Field>
          <Field label="After">
            <select className="select" value={after} onChange={(e) => setAfter(e.target.value)}>
              {options}
            </select>
          </Field>
          <Button
            variant="primary"
            busy={diff.isFetching}
            onClick={() => (asked === path ? void diff.refetch() : setAsked(path))}
          >
            Compare
          </Button>
        </div>
      </Card>
      <Query query={diff}>{(found) => <Diff diff={found} />}</Query>
    </>
  );
}

function Diff({ diff }: { diff: SnapshotDiffView }) {
  const names = useNames();
  return (
    <>
      <Card title="What each shelf kept" flush>
        <div className="table-scroll">
          <table className="table" aria-label="How many queries kept each list, by shelf">
            <thead>
              <tr>
                <th>Shelf</th>
                <th className="num">Queries</th>
                <th className="num">Kept the vector top 10</th>
                <th className="num">Kept the hybrid top 5</th>
                <th className="num">Kept the hybrid top 10</th>
                <th className="num">Kept the text top 5</th>
                <th className="num">Kept the text top 20</th>
                <th className="num">Largest move of a score</th>
              </tr>
            </thead>
            <tbody>
              {diff.shelves.map((row) => (
                <tr key={row.shelf}>
                  <td className="strong">{names.shelf(row.shelf)}</td>
                  <td className="num">{row.queries}</td>
                  <td className="num">{row.vector10}</td>
                  <td className="num">{row.hybrid5}</td>
                  <td className="num">{row.hybrid10}</td>
                  <td className="num">{row.fts5}</td>
                  <td className="num">{row.fts20}</td>
                  <td className="num">{driftWords(row.drift)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="quality-note help">
          {diff.onlyInAfter === 0
            ? "No query is only in the second snapshot."
            : `${queryWords(diff.onlyInAfter)} ${diff.onlyInAfter === 1 ? "is" : "are"} only in the second snapshot.`}
        </p>
      </Card>
      {diff.changed.length === 0 ? (
        <p>Every query keeps the same hybrid top 5.</p>
      ) : (
        <>
          <p className="muted">
            {plural(diff.changed.length, "changed list")} in the hybrid top 5, shown by the ids of their chunks.
          </p>
          {diff.changed.map((change) => (
            <Card
              key={`${change.shelf}\n${change.query}`}
              title={change.query}
              actions={<span className="chip">{names.shelf(change.shelf)}</span>}
            >
              <DiffLists before={change.before} after={change.after} />
            </Card>
          ))}
        </>
      )}
    </>
  );
}

// The server says null when a list got shorter, because the move of a score has no number then.
function driftWords(drift: number | null): string {
  if (drift === null) return "A list got shorter";
  if (drift === 0) return "None";
  return drift < 0.001 ? "Under 0.001" : drift.toFixed(3);
}
