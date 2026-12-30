// The first page: what the library holds, the band that takes files and one card for each shelf.
import { useState } from "react";
import type { LibrarySummary, ShelfView } from "../../../src/app/contract.ts";
import { CommandHint, Empty, Field, Icon, Page, Query, Stat, Time } from "../kit/index.tsx";
import { formatNumber } from "../lib/format.ts";
import { href, useApi, type Route } from "../state.ts";
import { DropBand } from "./drop-band.tsx";
import { ShelfCard } from "./shelf-card.tsx";
import { filterShelves, lastEvalStat } from "./summary.ts";
import "./library.css";

export default function LibraryView(_: { route: Route }) {
  const summary = useApi<LibrarySummary>("/api/library");
  return (
    <Page title="Library" hint="Each shelf is one search tool for your AI tools. Each source is cut into passages that are called chunks.">
      <Query query={summary}>{(data) => <Library summary={data} />}</Query>
    </Page>
  );
}

function Library({ summary }: { summary: LibrarySummary }) {
  const { indexState, jobsInReview } = summary;
  const firstUse = indexState === "empty" || (indexState === "current" && summary.sources === 0);
  return (
    <>
      {jobsInReview > 0 ? (
        <div className="banner" data-tone="warn">
          <Icon name="wait" />
          <div className="grow">
            {jobsInReview === 1
              ? "1 import waits for your review. AI tools do not see it yet. "
              : `${formatNumber(jobsInReview)} imports wait for your review. AI tools do not see them yet. `}
            <a href={href("imports")}>Open Imports</a>
          </div>
        </div>
      ) : null}
      {indexState === "legacy" ? (
        <div className="banner" data-tone="warn">
          <Icon name="warn" />
          <div className="col grow">
            <div>This library was made by an older version.</div>
            <CommandHint command="node src/cli.ts migrate">This command updates it, after a backup.</CommandHint>
          </div>
        </div>
      ) : null}
      {indexState === "newer" ? (
        <div className="banner" data-tone="warn">
          <Icon name="warn" />
          <div className="grow">A newer version of the app made this library, so this one only reads it.</div>
        </div>
      ) : null}
      {firstUse ? (
        <>
          <Empty title="Your library is empty.">
            Add a book, a course or notes that you have the right to use. The app turns them into passages that your AI tools can search.
          </Empty>
          <DropBand />
        </>
      ) : (
        <>
          <Tiles summary={summary} />
          <DropBand />
          <Shelves />
        </>
      )}
    </>
  );
}

function Tiles({ summary }: { summary: LibrarySummary }) {
  const evalStat = lastEvalStat(summary.lastRun, summary.baseline);
  const last = summary.lastImport;
  return (
    <div className="grid-5">
      <Stat label="Sources" value={formatNumber(summary.sources)} />
      <Stat label="Chunks" value={formatNumber(summary.chunks)} />
      <Stat label="Shelves" value={formatNumber(summary.shelves)} />
      <Stat label="Last eval" value={evalStat.value} note={evalStat.note} delta={evalStat.delta} />
      <Stat
        label="Last import"
        value={
          last ? (
            // A long title would make all five tiles tall, so three lines show and the rest is on the source page.
            <a className="library-title" href={href("item", [last.slug])} title={last.title}>
              {last.title}
            </a>
          ) : (
            <span className="library-title">None yet</span>
          )
        }
        note={last ? <Time iso={last.at} /> : undefined}
      />
    </div>
  );
}

function Shelves() {
  const shelves = useApi<ShelfView[]>("/api/shelves");
  const [text, setText] = useState("");
  return (
    <Query query={shelves}>
      {(data) => {
        const shown = filterShelves(data, text);
        return (
          <>
            <div className="library-filter">
              <Field label="Filter the sources by title or slug">
                <input className="input" type="search" value={text} onChange={(event) => setText(event.target.value)} />
              </Field>
            </div>
            {shown.length ? (
              shown.map(({ shelf, sources }) => <ShelfCard key={shelf.id} shelf={shelf} sources={sources} />)
            ) : (
              <Empty title={text.trim() ? "No source matches this text." : "No shelf exists yet."} />
            )}
          </>
        );
      }}
    </Query>
  );
}
