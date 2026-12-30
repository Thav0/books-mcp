// One source of the library: its head and five tabs. The tab and the open chunk are kept in the address.
import type { HeadingNode, QuestionView, ShelfView, SourceDetail, SourceKind } from "../../../src/app/contract.ts";
import { Badge, Bars, Card, Empty, Icon, Page, Progress, Query, Stat, Tabs, Time, Tree, type IconName, type TreeNode } from "../kit/index.tsx";
import { formatNumber, formatPercent, plural } from "../lib/format.ts";
import { go, href, useApi, type Route } from "../state.ts";
import { Chunks } from "./chunks.tsx";
import "./item.css";

type Tab = "overview" | "structure" | "chunks" | "quality" | "history";

const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "structure", label: "Structure" },
  { id: "chunks", label: "Chunks" },
  { id: "quality", label: "Quality" },
  { id: "history", label: "History" },
];

const KINDS: Record<SourceKind, { icon: IconName; word: string }> = {
  book: { icon: "book", word: "Book" },
  course: { icon: "course", word: "Course" },
  web: { icon: "web", word: "Web pages" },
  transcript: { icon: "audio", word: "Transcript" },
  notes: { icon: "notes", word: "Notes" },
};

export default function ItemView({ route }: { route: Route }) {
  const [slug, asked] = route.path;
  const detail = useApi<SourceDetail>(slug ? `/api/sources/${encodeURIComponent(slug)}` : null);
  const shelves = useApi<ShelfView[]>("/api/shelves");
  const tab = TABS.find((entry) => entry.id === asked)?.id ?? "overview";
  const data = detail.data;

  if (!data || detail.isError) {
    return (
      <Page title="Source">
        <Query query={detail}>{() => null}</Query>
        {!slug || detail.isError ? (
          <p>
            <a href={href("library")}>Go to the library</a>
          </p>
        ) : null}
      </Page>
    );
  }

  return (
    <Page
      title={data.title}
      hint="Search returns chunks and not whole books, so clean headings and sensible chunk sizes decide what your AI tool can find."
      actions={
        <a className="btn" href={href("search", [], { shelf: data.shelfId, book: data.slug })}>
          <Icon name="search" /> Search this source
        </a>
      }
    >
      <Head detail={data} shelfTitle={shelves.data?.find((shelf) => shelf.id === data.shelfId)?.title ?? data.shelfId} />
      <Tabs
        label="Parts of this source"
        items={TABS}
        value={tab}
        onChange={(id) => go("item", id === "overview" ? [data.slug] : [data.slug, id])}
      />
      {tab === "overview" ? <Overview detail={data} /> : null}
      {tab === "structure" ? <Structure slug={data.slug} /> : null}
      {tab === "chunks" ? <Chunks key={data.slug} slug={data.slug} total={data.chunks} open={route.query.chunk ?? null} /> : null}
      {tab === "quality" ? <Quality detail={data} /> : null}
      {tab === "history" ? <History detail={data} /> : null}
    </Page>
  );
}

function Head({ detail, shelfTitle }: { detail: SourceDetail; shelfTitle: string }) {
  const kind = KINDS[detail.kind];
  return (
    <div className="card item-head">
      <div className="row">
        <span className="mono muted">{detail.slug}</span>
        <a className="chip" href={href("library")}>
          Shelf: {shelfTitle}
        </a>
        <span className="chip">
          <Icon name={kind.icon} size={12} /> {kind.word}
        </span>
        {detail.localOnly ? (
          <span className="chip">
            <Icon name="lock" size={12} /> Local use only
          </span>
        ) : null}
        {detail.health === "good" ? <Badge tone="ok">Good</Badge> : null}
        {detail.health === "warn" ? <Badge tone="warn">{plural(detail.warnings.length, "warning")}</Badge> : null}
        {detail.health === "review" ? <Badge tone="crit">Needs review</Badge> : null}
      </div>
      {detail.licenceNote ? <p className="small muted">{detail.licenceNote}</p> : null}
      <Warnings warnings={detail.warnings} />
    </div>
  );
}

function Warnings({ warnings }: { warnings: string[] }) {
  if (!warnings.length) return null;
  return (
    <ul className="item-warnings">
      {warnings.map((warning) => (
        <li key={warning}>
          <Icon name="warn" size={14} />
          <span>{warning}</span>
        </li>
      ))}
    </ul>
  );
}

function When({ iso }: { iso: string | null }) {
  return iso ? <Time iso={iso} /> : <>Not recorded</>;
}

function Overview({ detail }: { detail: SourceDetail }) {
  const { converter, converterVersion, origin } = detail;
  return (
    <>
      <div className="item-stats">
        <Stat label="Chunks" value={formatNumber(detail.chunks)} />
        <Stat label="Average tokens" value={formatNumber(detail.tokens.average)} />
        <Stat label="Largest chunk" value={formatNumber(detail.tokens.max)} note="tokens" />
        <Stat label="Tiny chunks" value={formatNumber(detail.tiny)} />
        <Stat label="Heading paths" value={formatNumber(detail.headingPaths)} />
        <Stat label="All tokens" value={formatNumber(detail.tokensAll.total)} />
      </div>
      <div className="item-two">
        <Card title="Where it came from">
          <dl className="item-facts">
            <dt>File</dt>
            <dd>{origin.name ?? "Not recorded"}</dd>
            <dt>Start of its hash</dt>
            <dd className={origin.sha256Prefix ? "mono" : undefined}>{origin.sha256Prefix ?? "Not recorded"}</dd>
            <dt>Converter</dt>
            <dd>{converter ? [converter, converterVersion].filter(Boolean).join(" ") : "Not recorded"}</dd>
            <dt>Added</dt>
            <dd>
              <When iso={detail.addedAt} />
            </dd>
            <dt>Updated</dt>
            <dd>
              <When iso={detail.updatedAt} />
            </dd>
            {detail.jobId ? (
              <>
                <dt>Import</dt>
                <dd>
                  <a href={href("imports", [detail.jobId])}>Open the import</a>
                </dd>
              </>
            ) : null}
          </dl>
        </Card>
        <Golden detail={detail} />
      </div>
    </>
  );
}

// A rank of null means "not found" or "not run yet". Only the list of questions tells the two apart.
function Golden({ detail }: { detail: SourceDetail }) {
  const unsure = detail.golden.some((entry) => entry.hybridRank === null || entry.vectorRank === null);
  const questions = useApi<QuestionView[]>(unsure ? "/api/questions" : null);
  const list = (views: QuestionView[]) => (
    <ul className="item-golden">
      {detail.golden.map(({ question, heading, hybridRank, vectorRank }) => {
        const ran = views.some((view) => view.book === detail.slug && view.question === question && view.last !== null);
        return (
          <li key={question}>
            <span>{question}</span>
            <span className="small muted">
              {heading ? `It expects a heading that holds "${heading}".` : "It expects any passage of this source."}
            </span>
            <span className="row">
              <span className="small muted">Hybrid search</span>
              <Place rank={hybridRank} ran={ran} />
              <span className="small muted">Vector search</span>
              <Place rank={vectorRank} ran={ran} />
            </span>
          </li>
        );
      })}
    </ul>
  );
  return (
    <Card title="Golden questions">
      {!detail.golden.length ? (
        <Empty
          title="No golden question points at this source yet."
          action={
            <a className="btn" href={href("quality", ["golden"])}>
              Open the golden questions
            </a>
          }
        />
      ) : unsure ? (
        <Query query={questions}>{list}</Query>
      ) : (
        list([])
      )}
    </Card>
  );
}

function Place({ rank, ran }: { rank: number | null; ran: boolean }) {
  if (rank !== null && rank <= 5) return <Badge tone="ok">Place {rank}</Badge>;
  if (rank !== null || ran) return <Badge tone="crit">Not in the first five</Badge>;
  return <Badge tone="idle">Not run yet</Badge>;
}

const toTree = (node: HeadingNode): TreeNode => ({
  title: node.title || "(no heading)",
  count: node.chunks,
  children: node.children.map(toTree),
});

function Structure({ slug }: { slug: string }) {
  const structure = useApi<HeadingNode[]>(`/api/sources/${encodeURIComponent(slug)}/structure`);
  return (
    <Card title="Heading tree">
      <Query query={structure}>
        {(nodes) =>
          nodes.length ? (
            <Tree label="Headings of this source, with their chunks" nodes={nodes.map(toTree)} />
          ) : (
            <Empty title="This source has no chunks." />
          )
        }
      </Query>
    </Card>
  );
}

function Quality({ detail }: { detail: SourceDetail }) {
  const bins = Object.entries(detail.depth)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([depth, value]) => ({ label: depth === "0" ? "no heading" : `depth ${depth}`, value }));
  const sizes = [
    { word: "tiny", count: detail.tiny },
    { word: "oversized", count: detail.oversized },
  ];
  return (
    <>
      <Card>
        <Bars label="Chunks by heading depth" bins={bins} unit="chunks" />
      </Card>
      <div className="item-two">
        <Card title="Tiny and oversized chunks">
          <div className="col gap-16">
            {sizes.map(({ word, count }) => (
              <div className="col" key={word}>
                <span>
                  {formatNumber(count)} of {plural(detail.chunks, "chunk")} {count === 1 ? "is" : "are"} {word}
                  {count ? ` (${formatPercent(count, detail.chunks)})` : ""}.
                </span>
                <Progress label={`Share of ${word} chunks`} value={count} max={detail.chunks || 1} />
              </div>
            ))}
          </div>
        </Card>
        <Card title="Tokens in a chunk">
          <dl className="item-facts">
            <dt>Smallest</dt>
            <dd>{formatNumber(detail.tokensAll.min)}</dd>
            <dt>Median</dt>
            <dd>{formatNumber(detail.tokensAll.median)}</dd>
            <dt>Average</dt>
            <dd>{formatNumber(detail.tokens.average)}</dd>
            <dt>Largest</dt>
            <dd>{formatNumber(detail.tokens.max)}</dd>
          </dl>
        </Card>
      </div>
      <Card title="Warnings">
        {detail.warnings.length ? <Warnings warnings={detail.warnings} /> : <p>This source has no warnings.</p>}
      </Card>
    </>
  );
}

function History({ detail }: { detail: SourceDetail }) {
  return (
    <Card title="History">
      <dl className="item-facts">
        <dt>Added</dt>
        <dd>
          <When iso={detail.addedAt} />
        </dd>
        <dt>Updated</dt>
        <dd>
          <When iso={detail.updatedAt} />
        </dd>
        <dt>Import</dt>
        <dd>
          {detail.jobId ? (
            <a href={href("imports", [detail.jobId])}>Open the job that imported it</a>
          ) : (
            "No import job is recorded for this source."
          )}
        </dd>
      </dl>
    </Card>
  );
}
