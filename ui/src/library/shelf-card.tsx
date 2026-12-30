// One shelf: its head, its description and the table of its sources.
import type { ShelfView, SourceKind, SourceRow } from "../../../src/app/contract.ts";
import { Badge, Card, Icon, Time, type IconName } from "../kit/index.tsx";
import { formatNumber, plural } from "../lib/format.ts";
import { href } from "../state.ts";

const KINDS: Record<SourceKind, { icon: IconName; word: string }> = {
  book: { icon: "book", word: "Book" },
  course: { icon: "course", word: "Course" },
  web: { icon: "web", word: "Web pages" },
  transcript: { icon: "audio", word: "Transcript" },
  notes: { icon: "notes", word: "Notes" },
};

function Health({ source }: { source: SourceRow }) {
  if (source.health === "review") return <Badge tone="crit">Needs review</Badge>;
  if (source.health === "warn") return <Badge tone="warn">{plural(source.warnings.length, "warning")}</Badge>;
  return <Badge tone="ok">Good</Badge>;
}

export function ShelfCard({ shelf, sources }: { shelf: ShelfView; sources: SourceRow[] }) {
  return (
    <Card
      flush
      title={shelf.title}
      actions={
        <>
          <span className="mono muted">{shelf.toolName}</span>
          <span className="small muted">
            {plural(shelf.sources.length, "source")}, {plural(shelf.chunks, "chunk")}
          </span>
          {shelf.recall ? (
            <span className="small" title="Golden questions of this shelf with the answer in the first five">
              {formatNumber(shelf.recall.hit)} of {formatNumber(shelf.recall.total)} found
            </span>
          ) : null}
          {shelf.guarded ? <Badge tone="info" icon="lock">Guarded</Badge> : null}
        </>
      }
    >
      {shelf.description ? <p className="library-description">{shelf.description}</p> : null}
      {sources.length === 0 ? (
        <p className="library-description muted">No source is on this shelf yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="table" aria-label={`Sources on the shelf ${shelf.title}`}>
            <thead>
              <tr>
                <th>Title</th>
                <th>Kind</th>
                <th className="num">Chunks</th>
                <th className="num">Average tokens</th>
                <th>Health</th>
                <th>
                  <span className="library-sr">Licence</span>
                </th>
                <th>Added</th>
              </tr>
            </thead>
            <tbody>
              {sources.map((source) => (
                <tr key={source.slug}>
                  <td className="library-name">
                    <a className="strong" href={href("item", [source.slug])}>
                      {source.title}
                    </a>
                    <div className="mono muted">{source.slug}</div>
                  </td>
                  <td className="library-nowrap">
                    <span className="library-kind">
                      <Icon name={KINDS[source.kind].icon} />
                      <span>{KINDS[source.kind].word}</span>
                    </span>
                  </td>
                  <td className="num">{formatNumber(source.chunks)}</td>
                  <td className="num">{formatNumber(source.tokens.average)}</td>
                  <td>
                    <Health source={source} />
                  </td>
                  <td>
                    {source.localOnly ? (
                      <span className="muted" title="Local use only">
                        <Icon name="lock" />
                        <span className="library-sr">Local use only</span>
                      </span>
                    ) : null}
                  </td>
                  <td className="library-nowrap small muted">{source.addedAt ? <Time iso={source.addedAt} /> : "Not recorded"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
