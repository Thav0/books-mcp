// What the tests of the app server share: a start of the app as a person makes it, the requests with its token,
// its event stream, and a request whose headers the test chooses.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import type { AppEvent } from "../../src/app/contract.ts";
import { makeTempLibrary } from "../fixtures/library.ts";
import { envOf, ROOT } from "./library-commands.ts";

const START_MS = 20_000;
const STOP_MS = 5_000;
const EVENT_MS = 15_000;
const ADDRESS = /^books-mcp app: (http:\/\/127\.0\.0\.1:(\d+))\/#token=([\w-]+)$/;

export type EventStream = {
  next(type?: string, ms?: number): Promise<AppEvent>; // waits for the next event, or the next of one type
  close(): void;
};

export type App = {
  origin: string;
  port: number;
  token: string;
  child: ChildProcess;
  api(path: string, init?: RequestInit): Promise<Response>; // adds the token header
  json<T>(path: string, init?: RequestInit): Promise<T>; // fails the test unless the status is 2xx
  events(): Promise<EventStream>;
  output(): string; // everything the process printed
  stop(): Promise<void>; // ends the process and waits for its exit
};

export async function startApp(
  t: TestContext,
  library: string,
  options: { args?: string[]; env?: Record<string, string> } = {},
): Promise<App> {
  const child = spawn(
    process.execPath,
    [join(ROOT, "src/cli.ts"), "app", "--port", "0", "--no-open", ...(options.args ?? [])],
    { env: envOf(library, options.env), stdio: ["ignore", "pipe", "pipe"] },
  );
  let printed = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (printed += chunk));
  const exited = once(child, "close");
  const streams = new Set<EventStream>();
  const stop = async () => {
    for (const stream of streams) stream.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const hard = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
    await exited;
    clearTimeout(hard);
  };
  t.after(stop);

  const address = await new Promise<RegExpExecArray>((resolve, reject) => {
    const fail = (why: string) => reject(new Error(`the app ${why}, and it printed:\n${printed}`));
    const late = setTimeout(() => fail("printed no address line in time"), START_MS);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const match = ADDRESS.exec(line);
      if (!match) return;
      clearTimeout(late);
      resolve(match);
    });
    void exited.then(() => {
      clearTimeout(late);
      fail("ended before its address line");
    });
  });
  const [, origin, port, token] = address as unknown as [string, string, string, string];

  const api = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    const request = () => fetch(`${origin}${path}`, { ...init, headers });
    try {
      return await request();
    } catch (error) {
      // The server closes a connection that was idle for 5 seconds. A test that runs a command for longer
      // than that between two requests can get the closed one back on Windows. A request with no body did
      // not reach the server then, so it is sent once more.
      const reset = ((error as Error).cause as { code?: string } | undefined)?.code === "ECONNRESET";
      if (!reset || init.body != null) throw error;
      return request();
    }
  };
  return {
    origin,
    port: Number(port),
    token,
    child,
    api,
    async json<T>(path: string, init?: RequestInit): Promise<T> {
      const response = await api(path, init);
      const text = await response.text();
      assert.ok(response.ok, `${init?.method ?? "GET"} ${path} answered ${response.status}: ${text}`);
      return JSON.parse(text) as T;
    },
    async events() {
      const stream = await openEvents(api);
      streams.add(stream);
      return stream;
    },
    output: () => printed,
    stop,
  };
}

// A start of the app on a copy of a template library. The removal of the copy is registered after the stop of
// the app, because the hooks run in that order and Windows does not remove a folder with open files.
export async function startAppOnCopy(
  t: TestContext,
  template: string,
  options: { args?: string[]; env?: Record<string, string> } = {},
): Promise<{ library: string; app: App }> {
  const library = await makeTempLibrary();
  cpSync(template, library.dir, { recursive: true });
  try {
    return { library: library.dir, app: await startApp(t, library.dir, options) };
  } finally {
    t.after(library.remove);
  }
}

// One block of the stream: `event: <type>` and `data: <JSON of { key, data }>`.
function eventOf(block: string): AppEvent {
  const field = (name: string) =>
    block
      .split("\n")
      .filter((line) => line.startsWith(`${name}: `))
      .map((line) => line.slice(name.length + 2))
      .join("\n");
  return { type: field("event"), ...(JSON.parse(field("data")) as { key?: string; data: unknown }) };
}

async function openEvents(api: (path: string, init?: RequestInit) => Promise<Response>): Promise<EventStream> {
  const controller = new AbortController();
  const response = await api("/api/events", { signal: controller.signal });
  assert.equal(response.status, 200, "the event stream did not open");
  const events: AppEvent[] = [];
  let ended = false;
  let wake = () => {};
  void (async () => {
    let text = "";
    try {
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
          events.push(eventOf(text.slice(0, end)));
          text = text.slice(end + 2);
        }
        wake();
      }
    } catch {}
    ended = true;
    wake();
  })();
  return {
    async next(type, ms = EVENT_MS) {
      const deadline = Date.now() + ms;
      for (;;) {
        const at = events.findIndex((event) => type === undefined || event.type === type);
        if (at >= 0) return events.splice(at, 1)[0]!;
        const left = deadline - Date.now();
        assert.ok(!ended && left > 0, `no ${type ?? "further"} event ${ended ? "before the stream ended" : "in time"}`);
        await new Promise<void>((resolve) => {
          const late = setTimeout(resolve, left);
          wake = () => {
            clearTimeout(late);
            resolve();
          };
        });
      }
    },
    close: () => controller.abort(),
  };
}

type RawResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

// Sends the headers that it is given and no `Host` of its own, so a test can send a wrong one. An event stream
// never ends, so its connection is closed after a moment.
export function rawRequest(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  const { method = "GET", path, headers = {}, body } = options;
  return new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, method, path, headers, setHost: false, agent: false }, (response) => {
      let text = "";
      const done = () => resolve({ status: response.statusCode!, headers: response.headers, body: text });
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("end", done);
      response.on("error", reject);
      if (response.headers["content-type"]?.startsWith("text/event-stream")) {
        setTimeout(() => {
          done();
          sent.destroy();
        }, 200);
      }
    });
    sent.on("error", reject);
    sent.end(body);
  });
}
