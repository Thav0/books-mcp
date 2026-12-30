// Every request to the app server goes through here: it carries the key of this start, and a failed one throws
// one kind of error.
import type { ApiError } from "../../../src/app/contract.ts";
import { asSentence } from "./format.ts";

export class ApiFailure extends Error {
  status: number;
  code: string; // the code of the server, or "network" when no answer of the app came
  detail: string[];

  constructor(status: number, code: string, message: string, detail: string[] = []) {
    super(message);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

const noAnswer = () => new ApiFailure(0, "network", "The app did not answer. Check that it still runs in its terminal.");
const strangeAnswer = (status: number) =>
  new ApiFailure(status, "network", `The app sent an answer that the screen cannot read (status ${status}).`);

// The part of XMLHttpRequest that an upload uses. The handlers take `any` so that the browser's own type fits.
export type UploadRequest = {
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  send(body: Blob): void;
  abort(): void;
  upload: { onprogress: ((event: any) => unknown) | null };
  onload: ((...args: any[]) => unknown) | null;
  onerror: ((...args: any[]) => unknown) | null;
  onabort: ((...args: any[]) => unknown) | null;
  status: number;
  responseText: string;
};

export function createApi(options: { origin: string; token: string; fetch: typeof fetch; onStale: () => void }) {
  // A browser refuses a `fetch` that is called on another object, so it is kept as a plain function.
  const { origin, token, fetch: ask, onStale } = options;
  const authorization = `Bearer ${token}`;
  let stale = false;

  function read<T>(status: number, text: string): T {
    let body: unknown;
    if (status !== 204) {
      try {
        body = JSON.parse(text);
      } catch {
        throw strangeAnswer(status);
      }
    }
    if (status >= 200 && status < 300) return body as T;
    const error = (body as Partial<ApiError> | null | undefined)?.error;
    if (!error?.code) throw strangeAnswer(status);
    if (status === 403 && error.code === "token" && !stale) {
      stale = true;
      onStale();
    }
    throw new ApiFailure(status, error.code, asSentence(error.message ?? ""), error.detail);
  }

  // A request that the caller gave up keeps its own error, so it is not shown as a failure of the app.
  async function orNoAnswer<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (signal?.aborted) throw error;
      throw noAnswer();
    }
  }

  async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { authorization };
    if (body !== undefined) headers["content-type"] = "application/json";
    const sent = body === undefined ? undefined : JSON.stringify(body);
    const response = await orNoAnswer(() => ask(origin + path, { method, headers, body: sent, signal }), signal);
    return read<T>(response.status, await orNoAnswer(() => response.text(), signal));
  }

  return {
    get: <T>(path: string, signal?: AbortSignal) => call<T>("GET", path, undefined, signal),
    post: <T>(path: string, body?: unknown, signal?: AbortSignal) => call<T>("POST", path, body, signal),
    put: <T>(path: string, body: unknown) => call<T>("PUT", path, body),
    del: <T>(path: string) => call<T>("DELETE", path),

    async stream(path: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
      const response = await orNoAnswer(() => ask(origin + path, { headers: { authorization }, signal }), signal);
      if (response.ok && response.body) return response.body;
      read(response.status, await orNoAnswer(() => response.text(), signal));
      throw strangeAnswer(response.status);
    },

    // `fetch` cannot say how much it has sent, so a file goes through the request that the caller hands in.
    upload<T>(request: UploadRequest, path: string, file: Blob, onProgress: (sent: number) => void, signal?: AbortSignal): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const stop = () => request.abort();
        const end = (settle: () => void) => {
          signal?.removeEventListener("abort", stop);
          settle();
        };
        request.open("POST", origin + path);
        request.setRequestHeader("authorization", authorization);
        request.upload.onprogress = (event: { loaded: number }) => onProgress(event.loaded);
        request.onload = () =>
          end(() => {
            try {
              resolve(read<T>(request.status, request.responseText));
            } catch (error) {
              reject(error);
            }
          });
        request.onerror = () => end(() => reject(noAnswer()));
        request.onabort = () => end(() => reject(signal?.aborted ? signal.reason : noAnswer()));
        signal?.addEventListener("abort", stop, { once: true });
        request.send(file);
      });
    },
  };
}
