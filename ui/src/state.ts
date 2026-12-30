// What a view imports: the requests, the queries, the address, what the events of the server told and the
// files that were dropped. The last names of the file are for the shell only.
import { QueryClient, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { EvalEventData, JobView, UploadView } from "../../src/app/contract.ts";
import { ApiFailure, createApi } from "./lib/api.ts";
import { createKeyedStore, type KeyedStore } from "./lib/keyed-store.ts";
import { createLive, followStream } from "./lib/live.ts";
import { saveLearn } from "./lib/preferences.ts";
import { formatRoute, parseRoute, type Route, type ViewName } from "./lib/routes.ts";

export { ApiFailure };
export type { Route, ViewName };

// The app runs on this machine, so a machine with no network must not pause its requests.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 5000, retry: false, refetchOnWindowFocus: false, networkMode: "always" },
    mutations: { retry: false, networkMode: "always" },
  },
});

let client: ReturnType<typeof createApi>; // set by `start`, before the screen is drawn
const live = createLive(refresh);
const flags = createKeyedStore<boolean>(); // "stale", "reconnecting" and "learn"
const dropped = createKeyedStore<File[]>(); // under "files"
const NO_LINES: string[] = [];
const NO_FILES: File[] = [];

export const api = {
  get: <T>(path: string, signal?: AbortSignal): Promise<T> => client.get<T>(path, signal),
  post: <T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> => client.post<T>(path, body, signal),
  put: <T>(path: string, body: unknown): Promise<T> => client.put<T>(path, body),
  del: <T>(path: string): Promise<T> => client.del<T>(path),
  // POST /api/uploads?name=<name> with the bytes of the file. `onProgress` gets the bytes sent so far.
  upload: (file: File, onProgress: (sent: number) => void, signal?: AbortSignal): Promise<UploadView> => {
    const path = `/api/uploads?name=${encodeURIComponent(file.name)}`;
    return client.upload<UploadView>(new XMLHttpRequest(), path, file, onProgress, signal);
  },
};

// One GET as a query with the key ["api", path]. A null path asks nothing.
export function useApi<T>(path: string | null, options?: { refetchMs?: number }): UseQueryResult<T> {
  return useQuery<T>({
    queryKey: ["api", path],
    queryFn: ({ signal }) => api.get<T>(path!, signal),
    enabled: path !== null,
    refetchInterval: options?.refetchMs ?? false,
  });
}

export function refresh(prefix?: string): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: ({ queryKey }) => queryKey[0] === "api" && (prefix === undefined || String(queryKey[1]).startsWith(prefix)),
  });
}

function watchHash(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(watchHash, () => location.hash);
  return useMemo(() => parseRoute(hash), [hash]);
}

export function href(view: ViewName, path?: string[], query?: Record<string, string>): string {
  return formatRoute(view, path, query);
}

export function go(view: ViewName, path?: string[], query?: Record<string, string>): void {
  location.hash = formatRoute(view, path, query);
}

function useStored<T>(store: KeyedStore<T>, key: string): T | undefined {
  const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener), [store, key]);
  return useSyncExternalStore(subscribe, () => store.get(key));
}

export function useJob(id: string): JobView | undefined {
  return useStored(live.jobs, id);
}

export function useJobIds(): string[] {
  return useSyncExternalStore(live.jobs.subscribeKeys, live.jobs.keys);
}

export function useActiveJob(): JobView | undefined {
  return useStored(live.active, "active");
}

export function useJobLog(id: string): string[] {
  return useStored(live.logs, id) ?? NO_LINES;
}

export function useEval(): EvalEventData | null {
  return useStored(live.evals, "eval") ?? null;
}

export function dropFiles(files: File[]): void {
  if (!files.length) return;
  dropped.set("files", [...(dropped.get("files") ?? NO_FILES), ...files]);
  go("imports", ["new"]);
}

export function useDroppedFiles(): File[] {
  return useStored(dropped, "files") ?? NO_FILES;
}

export function clearDroppedFiles(): void {
  dropped.remove("files");
}

// Takes one file out of the list, when its import started or the owner gave it up.
export function removeDroppedFile(file: File): void {
  const rest = (dropped.get("files") ?? NO_FILES).filter((other) => other !== file);
  if (rest.length) dropped.set("files", rest);
  else dropped.remove("files");
}

export function useLearn(): boolean {
  const subscribe = useCallback((listener: () => void) => flags.subscribe("learn", listener), []);
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.learn !== "off");
}

// What follows is for the shell only.

export const TOKEN_KEY = "books-mcp.token";
const stop = new AbortController();
let late: ReturnType<typeof setTimeout> | undefined;

// The app was started again, so the key of this tab opens nothing any more. It is thrown away.
function onStale() {
  stop.abort();
  try {
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {}
  flags.set("stale", true);
}

// A short gap is not worth a word, so "reconnecting" shows only after two seconds.
function onDown() {
  live.lost();
  late ??= setTimeout(() => flags.set("reconnecting", true), 2000);
}

function onUp() {
  clearTimeout(late);
  late = undefined;
  flags.set("reconnecting", false);
}

export function start(token: string): void {
  client = createApi({ origin: location.origin, token, fetch, onStale });
  void followStream({
    open: (signal) => client.stream("/api/events", signal),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onEvent: live.handle,
    onUp,
    onDown,
    signal: stop.signal,
  });
}

export function useStale(): boolean {
  return useStored(flags, "stale") ?? false;
}

export function useConnection(): "connected" | "reconnecting" {
  return useStored(flags, "reconnecting") ? "reconnecting" : "connected";
}

export function browserStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export function setLearn(on: boolean): void {
  saveLearn(on, document.documentElement.dataset, browserStorage());
  flags.set("learn", on);
}
