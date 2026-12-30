// The search, as an AI tool asks the library. The address holds the search, so it can be linked to and the
// back button works: the form writes the address, and the address asks the server.
import { useMemo, useState, type FormEvent } from "react";
import type { NewQuestion, QuestionView, SearchMode, SearchResponse, SearchResult, ShelfView } from "../../../src/app/contract.ts";
import { Button, Empty, Field, Loading, Page, Query, Seg, toast } from "../kit/index.tsx";
import { api, ApiFailure, go, href, refresh, useApi, type Route } from "../state.ts";
import { markPieces, questionWords } from "./marks.ts";
import { Receives } from "./receives.tsx";
import "./search.css";

const MODES: { id: SearchMode; label: string }[] = [
  { id: "hybrid", label: "Hybrid" },
  { id: "vector", label: "Vector" },
  { id: "text", label: "Text" },
];

const EXPLAIN: Record<SearchMode, string> = {
  hybrid: "Hybrid joins the other two: it ranks by meaning and by words, then merges the two lists.",
  vector: "Vector finds text with a meaning near to your question, even with other words.",
  text: "Text finds the words themselves, and it loads no model.",
};

type Draft = { q: string; shelf: string; book: string; mode: SearchMode; limit: number };

function readAddress(query: Record<string, string>): Draft {
  const limit = Math.floor(Number(query.limit));
  return {
    q: query.q ?? "",
    shelf: query.shelf ?? "",
    book: query.book ?? "",
    mode: MODES.find((mode) => mode.id === query.mode)?.id ?? "hybrid",
    limit: limit >= 1 && limit <= 10 ? limit : 5,
  };
}

function queryOf({ q, shelf, book, mode, limit }: Draft): Record<string, string> {
  return { q: q.trim(), ...(shelf ? { shelf } : {}), ...(book ? { book } : {}), mode, limit: String(limit) };
}

export default function SearchView({ route }: { route: Route }) {
  const asked = readAddress(route.query);
  const address = JSON.stringify(asked);
  const [draft, setDraft] = useState(asked);
  const [seen, setSeen] = useState(address);
  const [tried, setTried] = useState(false);
  // A new address (a link, the back button) replaces what the form holds, while the field keeps its focus.
  if (seen !== address) {
    setSeen(address);
    setDraft(asked);
  }

  const searched = asked.q.trim().length >= 2;
  const shelves = useApi<ShelfView[]>("/api/shelves");
  const search = useApi<SearchResponse>(searched ? `/api/search?${new URLSearchParams(queryOf(asked))}` : null);
  const short = draft.q.trim().length < 2;

  function write(next: Draft) {
    // The same search again changes no address, so it is asked again here.
    if (href("search", [], queryOf(next)) === location.hash) void search.refetch();
    else go("search", [], queryOf(next));
  }

  // Once a question was searched, another shelf, source, mode or number of results searches again at once.
  function change(part: Partial<Draft>) {
    const next = { ...draft, ...part };
    setDraft(next);
    if (searched && next.q.trim().length >= 2) write(next);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (!short) write(draft);
  }

  return (
    <Page title="Search" hint="A hybrid search ranks the passages twice, by meaning and by words, and then merges the two ranks.">
      <Query query={shelves}>
        {(list) => (
          <form className="card search-form" role="search" onSubmit={submit} noValidate>
            <div className="card-body col gap-16">
              <Field label="Question" error={short && (tried || draft.q.trim()) ? "Type at least two characters to search." : null}>
                <input
                  className="input search-question"
                  type="search"
                  autoComplete="off"
                  placeholder="Ask your library a question"
                  value={draft.q}
                  onChange={(event) => setDraft({ ...draft, q: event.target.value })}
                />
              </Field>
              <div className="search-options">
                <Field label="Shelf">
                  <select className="select" value={draft.shelf} onChange={(event) => change({ shelf: event.target.value, book: "" })}>
                    <option value="">All shelves</option>
                    {list.map((shelf) => (
                      <option key={shelf.id} value={shelf.id}>{shelf.title}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Source">
                  <select className="select" value={draft.book} disabled={!draft.shelf} onChange={(event) => change({ book: event.target.value })}>
                    <option value="">All sources of the shelf</option>
                    {list
                      .find((shelf) => shelf.id === draft.shelf)
                      ?.sources.map((source) => (
                        <option key={source.slug} value={source.slug}>{source.title}</option>
                      ))}
                  </select>
                </Field>
                <div className="field">
                  <span className="label">Mode</span>
                  <Seg label="Search mode" items={MODES} value={draft.mode} onChange={(mode) => change({ mode })} />
                </div>
                <Field label="Results">
                  <select className="select" value={draft.limit} onChange={(event) => change({ limit: Number(event.target.value) })}>
                    {Array.from({ length: 10 }, (_, i) => (
                      <option key={i} value={i + 1}>{i + 1}</option>
                    ))}
                  </select>
                </Field>
                <Button type="submit" variant="primary" icon="search">Search</Button>
              </div>
              <p className="help">{EXPLAIN[draft.mode]}</p>
            </div>
          </form>
        )}
      </Query>
      {!searched ? (
        <Empty title="Ask your library as an AI tool does.">
          Type a question to see the passages that your AI tool would receive for it, and why they were picked.
        </Empty>
      ) : search.isPending && asked.mode !== "text" ? (
        <Loading label="A search by meaning takes about a third of a second." />
      ) : (
        <Query query={search}>{(found) => <Found found={found} shelves={shelves.data ?? []} />}</Query>
      )}
    </Page>
  );
}

function Found({ found, shelves }: { found: SearchResponse; shelves: ShelfView[] }) {
  const words = useMemo(() => questionWords(found.query), [found.query]);
  const titles = new Map(shelves.flatMap((shelf) => shelf.sources.map((source) => [source.slug, source.title] as const)));
  if (!found.results.length) {
    return <Empty title="No passage was found.">Try another mode, or use fewer or other words.</Empty>;
  }
  return (
    <div className="search-layout">
      <div className="search-results">
        {found.results.map((result) => (
          <Result
            key={result.id}
            result={result}
            title={titles.get(result.slug) ?? result.slug}
            words={words}
            mode={found.mode}
            question={found.query}
          />
        ))}
      </div>
      <Receives found={found} />
    </div>
  );
}

function Result({ result, title, words, mode, question }: { result: SearchResult; title: string; words: string[]; mode: SearchMode; question: string }) {
  const [saving, setSaving] = useState(false);
  const { rank, id, slug, headings, timestamp, text, score, vector, textRank } = result;

  async function save() {
    setSaving(true);
    // The golden question expects a heading that holds this text, so the deepest heading is the most exact.
    const heading = headings.at(-1)?.slice(0, 200);
    const body: NewQuestion = { question, book: slug, ...(heading ? { heading } : {}), origin: "search" };
    try {
      await api.post<QuestionView>("/api/questions", body);
      toast("The golden question was saved.", "ok");
      void refresh("/api/questions");
      void refresh("/api/sources/");
    } catch (error) {
      toast(error instanceof ApiFailure ? error.message : "The golden question could not be saved.", "crit");
    } finally {
      setSaving(false);
    }
  }

  return (
    <article className="card search-result">
      <div className="card-head">
        <span className="pill">{rank}</span>
        <div className="col search-where">
          <a className="strong" href={href("item", [slug])}>{title}</a>
          <span className="small muted">
            {headings.join(" > ") || "(no heading)"}
            {timestamp ? `, at ${timestamp}` : ""}
          </span>
        </div>
      </div>
      <div className="card-body col gap-16">
        <p className="search-text">
          {markPieces(text, words).map((piece, i) => (i % 2 ? <mark key={i}>{piece}</mark> : piece))}
        </p>
        <div className="row">
          {vector ? <span className="chip">vector #{vector.rank}, {vector.similarity.toFixed(2)}</span> : null}
          {textRank !== null ? <span className="chip">text #{textRank}</span> : null}
          {score !== null ? <span className="chip">{mode === "hybrid" ? "fused" : mode} score {score.toFixed(3)}</span> : null}
        </div>
        <div className="row">
          <a className="btn btn-s" href={href("item", [slug, "chunks"], { chunk: id })}>Open chunk</a>
          <Button small icon="check" busy={saving} onClick={() => void save()}>This is the right answer</Button>
        </div>
      </div>
    </article>
  );
}
