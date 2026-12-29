// The routes of the app itself: what runs, which routes there are, and the event stream.
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { changeIdOf, indexState, readMeta } from "../../db.ts";
import { LIBRARY } from "../../paths.ts";
import { readChangeId, withIndex, type AppContext } from "../context.ts";
import type { AppEvent, AppInfo, RouteInfo } from "../contract/common.ts";

const PING_MS = 15000;

function appInfo({ startedAt, origin }: AppContext): AppInfo {
  const index = withIndex((db) => {
    const meta = db ? readMeta(db) : {};
    return {
      indexState: db ? indexState(db) : ("empty" as const),
      changeId: db ? changeIdOf(db) : "",
      model: meta.embed_model
        ? { model: meta.embed_model, dtype: meta.embed_dtype!, dims: Number(meta.embed_dims) }
        : null,
    };
  });
  return {
    startedAt,
    origin,
    node: process.versions.node,
    platform: process.platform,
    rssBytes: process.memoryUsage.rss(),
    library: { path: LIBRARY, indexState: index.indexState, changeId: index.changeId },
    model: index.model,
  };
}

// Every route under /api once. A `use` or an `all` is not a route that answers, and neither is the catch-all
// that makes the 404.
export function routeList(api: Hono): RouteInfo[] {
  const routes = new Map<string, RouteInfo>();
  for (const { method, path } of api.routes) {
    if (method === "ALL" || !path.startsWith("/api/") || path.includes("*")) continue;
    routes.set(`${method} ${path}`, { method, path });
  }
  return [...routes.values()];
}

export function registerSystemRoutes(api: Hono, ctx: AppContext): void {
  api.get("/api/app", (c) => c.json(appInfo(ctx) satisfies AppInfo));
  api.get("/api/routes", (c) => c.json(routeList(api) satisfies RouteInfo[]));
  api.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const closed = new Promise<void>((resolve) => stream.onAbort(resolve));
      // One write after the other, so the events arrive in the order they were published.
      let written: Promise<unknown> = Promise.resolve();
      const send = ({ type, key, data }: AppEvent) => {
        const text = JSON.stringify({ key, data });
        written = written.then(() => stream.writeSSE({ event: type, data: text })).catch(() => {});
      };
      send({ type: "hello", data: { startedAt: ctx.startedAt, changeId: readChangeId() } });
      const unsubscribe = ctx.events.subscribe(send);
      const ping = setInterval(() => send({ type: "ping", data: null }), PING_MS);
      await closed;
      clearInterval(ping);
      unsubscribe();
    }),
  );
}
