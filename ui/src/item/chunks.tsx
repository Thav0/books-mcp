// The chunk table of one source, which has to stay quick with 10,000 rows and more, and the drawer of one
// chunk. Only the rows near the window are in the page, and their pages are asked when they come near.
import { keepPreviousData, useQueries, useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useCallback, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import type { ChunkDetail, ChunkPage, ChunkRow } from "../../../src/app/contract.ts";
import { Badge, Button, Drawer, Empty, Failed, Field, Loading, Query } from "../kit/index.tsx";
import { formatNumber } from "../lib/format.ts";
import { api, go, href } from "../state.ts";

const ROW = 36; // the height of a row and of the header row, as item.css says
const PAGE = 200; // the most rows that one request answers
const FLAGS = { tiny: "Tiny", oversized: "Oversized" };

export function Chunks({ slug, total, open }: { slug: string; total: number; open: string | null }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState({ first: 1, last: 1 });
  const [wanted, setWanted] = useState("");
  const virtual = useVirtualizer({ count: total, getScrollElement: () => scroller.current, estimateSize: () => ROW, overscan: 10 });
  const items = virtual.getVirtualItems();
  const from = Math.floor((items[0]?.index ?? 0) / PAGE);
  const to = Math.floor((items.at(-1)?.index ?? 0) / PAGE);
  const pages = useQueries({
    queries: Array.from({ length: to - from + 1 }, (_, i) => {
      const path = `/api/sources/${encodeURIComponent(slug)}/chunks?offset=${(from + i) * PAGE}&limit=${PAGE}`;
      return {
        queryKey: ["api", path],
        queryFn: ({ signal }: { signal: AbortSignal }) => api.get<ChunkPage>(path, signal),
        // A page that was seen stays. A change of the library invalidates it through `refresh`.
        staleTime: Infinity,
        gcTime: 30 * 60_000,
      };
    }),
  });
  const failed = pages.find((page) => page.isError);
  const waiting = !pages.some((page) => page.data) && pages.some((page) => page.isFetching);

  const measure = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const first = Math.min(total, Math.floor(element.scrollTop / ROW) + 1);
    // The header row is stuck over the top of the box, so its height is not room for rows.
    const last = Math.min(total, Math.max(first, Math.ceil((element.scrollTop + element.clientHeight - ROW) / ROW)));
    setShown((now) => (now.first === first && now.last === last ? now : { first, last }));
  }, [total]);
  // The box can change its size with no scroll, and then other rows show. The watch also measures once at the start.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    return () => watch.disconnect();
  }, [measure]);

  const close = useCallback(() => go("item", [slug, "chunks"]), [slug]);

  function move(event: KeyboardEvent) {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-index]");
    if (!step || !row) return;
    event.preventDefault();
    // The rows just outside the window are in the page too, so the next one is there to take the focus.
    scroller.current?.querySelector<HTMLAnchorElement>(`[data-index="${Number(row.dataset.index) + step}"] a`)?.focus();
  }

  // The number is a real link and goes by itself. A click anywhere else on its row does the same.
  function pick(event: MouseEvent) {
    const target = event.target as HTMLElement;
    const id = target.closest<HTMLElement>("[data-chunk]")?.dataset.chunk;
    if (id && !target.closest("a")) go("item", [slug, "chunks"], { chunk: id });
  }

  function jump(event: FormEvent) {
    event.preventDefault();
    const number = Math.floor(Number(wanted));
    if (number >= 1) virtual.scrollToIndex(Math.min(number, total) - 1, { align: "start" });
  }

  if (!total) return <Empty title="This source has no chunks." />;

  return (
    <>
      <div className="item-toolbar">
        <p className="small muted">
          Chunk {formatNumber(shown.first)} to {formatNumber(shown.last)} of {formatNumber(total)}
        </p>
        {waiting ? <Loading label="Reading the chunks." /> : null}
        <form className="item-jump" onSubmit={jump} noValidate>
          <Field label="Go to chunk number">
            <input className="input" type="number" min={1} max={total} value={wanted} onChange={(event) => setWanted(event.target.value)} />
          </Field>
          <Button type="submit">Go</Button>
        </form>
      </div>
      {failed ? <Failed error={failed.error} retry={() => void failed.refetch()} /> : null}
      <div className="card item-table" role="table" aria-label="Chunks of this source" aria-rowcount={total + 1}>
        <div className="item-scroll" ref={scroller} onScroll={measure} onKeyDown={move} onClick={pick}>
          <div className="item-header" role="rowgroup">
            <div className="item-grid" role="row" aria-rowindex={1}>
              <div role="columnheader" className="num item-num">Chunk</div>
              <div role="columnheader">Heading path</div>
              <div role="columnheader" className="num item-num">Tokens</div>
              <div role="columnheader">Flags</div>
              <div role="columnheader">Preview</div>
            </div>
          </div>
          <div className="item-body" role="rowgroup" style={{ height: virtual.getTotalSize() }}>
            {items.map(({ index, start }) => (
              <Row key={index} slug={slug} index={index} top={start} row={pages[Math.floor(index / PAGE) - from]?.data?.rows[index % PAGE]} />
            ))}
          </div>
        </div>
      </div>
      {open ? <ChunkDrawer slug={slug} id={open} total={total} onClose={close} /> : null}
    </>
  );
}

const Row = memo(function Row({ slug, index, row, top }: { slug: string; index: number; row: ChunkRow | undefined; top: number }) {
  const number = formatNumber(index + 1);
  return (
    <div className="item-grid item-row" role="row" aria-rowindex={index + 2} data-index={index} data-chunk={row?.id} style={{ transform: `translateY(${top}px)` }}>
      <div role="cell" className="num item-num">
        {row ? <a href={href("item", [slug, "chunks"], { chunk: row.id })}>{number}</a> : number}
      </div>
      {row ? (
        <>
          <div role="cell" className="truncate">{row.headings.join(" > ") || "(no heading)"}</div>
          <div role="cell" className="num item-num">{formatNumber(row.tokens)}</div>
          <div role="cell" className="item-flags">
            {row.flags.map((flag) => (
              <Badge key={flag} tone="warn">{FLAGS[flag]}</Badge>
            ))}
          </div>
          <div role="cell" className="truncate muted">{row.preview}</div>
        </>
      ) : (
        <div role="cell" className="item-wait">
          <span className="sr-only">This row is not here yet.</span>
        </div>
      )}
    </div>
  );
});

function ChunkDrawer({ slug, id, total, onClose }: { slug: string; id: string; total: number; onClose(): void }) {
  const path = `/api/chunks/${encodeURIComponent(id)}`;
  // The chunk on screen stays until the next one is here, so the focus stays on the button that asked for it.
  const chunk = useQuery<ChunkDetail>({
    queryKey: ["api", path],
    queryFn: ({ signal }) => api.get<ChunkDetail>(path, signal),
    placeholderData: keepPreviousData,
  });
  const data = chunk.data;
  const show = (next: string | null | undefined) => {
    if (next) go("item", [slug, "chunks"], { chunk: next });
  };
  return (
    <Drawer
      wide
      title={data ? `Chunk ${formatNumber(data.position + 1)} of ${formatNumber(total)}` : "Chunk"}
      onClose={onClose}
      foot={
        <>
          <Button disabled={!data?.previousId} onClick={() => show(data?.previousId)}>Previous chunk</Button>
          <Button disabled={!data?.nextId} onClick={() => show(data?.nextId)}>Next chunk</Button>
        </>
      }
    >
      <Query query={chunk}>
        {(found) => (
          <>
            <p className="strong">{found.headings.join(" > ") || "(no heading)"}</p>
            <p className="small muted">
              {formatNumber(found.tokens)} tokens{found.timestamp ? `, at ${found.timestamp}` : ""}
            </p>
            <div className="item-text">{found.text}</div>
          </>
        )}
      </Query>
    </Drawer>
  );
}
