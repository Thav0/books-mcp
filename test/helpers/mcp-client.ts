// A small client for a stdio MCP server, where one line is one JSON message. It is written by hand so that
// the tests see exactly what the server sends, with no client library in between.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type Message = { jsonrpc: "2.0"; id?: number; method?: string; result?: unknown; error?: unknown };

export type Call = { name: string; arguments: Record<string, unknown> };
export type Answered = Call & Pick<Message, "result" | "error">;

const REQUEST_LIMIT_MS = 20_000;
const EXIT_LIMIT_MS = 5_000;

export function startServer(script: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map<number, { resolve: (message: Message) => void; reject: (error: Error) => void }>();
  const notifications: Message[] = [];
  let stderr = "";
  let lastId = 0;

  const failure = (what: string) => new Error(`${what}\nstandard error of the server:\n${stderr}`);
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  // Writing to a server that has died must end in a failed request, not in a crash of the test process.
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Message;
    if (message.id === undefined) notifications.push(message);
    waiting.get(message.id!)?.resolve(message);
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on("close", (code) => {
      for (const request of waiting.values()) request.reject(failure(`the server exited with ${code}`));
      resolve(code);
    });
  });

  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);

  function request(method: string, params: object = {}): Promise<Message> {
    const id = ++lastId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(failure(`no answer to ${method}`)), REQUEST_LIMIT_MS);
      waiting.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          waiting.delete(id);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          waiting.delete(id);
          reject(error);
        },
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  }

  function notify(method: string): void {
    send({ jsonrpc: "2.0", method });
  }

  return {
    request,
    notify,
    // What the server sent without being asked, in the order of arrival.
    notifications,

    // Each labelled tool call with what the server answered. The request id is left out, because it
    // depends on how many requests came before.
    async callEach(calls: Record<string, Call>): Promise<Record<string, Answered>> {
      const answered: Record<string, Answered> = {};
      for (const [label, { name, arguments: input }] of Object.entries(calls)) {
        const { result, error } = await request("tools/call", { name, arguments: input });
        answered[label] = { name, arguments: input, result, error };
      }
      return answered;
    },

    async initialize(): Promise<Record<string, unknown>> {
      const { result, error } = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      });
      if (!result) throw failure(`initialize failed: ${JSON.stringify(error)}`);
      notify("notifications/initialized");
      return result as Record<string, unknown>;
    },

    async close(): Promise<{ code: number | null; ms: number }> {
      const start = performance.now();
      let stopped = false;
      const timer = setTimeout(() => {
        stopped = true;
        child.kill("SIGTERM");
      }, EXIT_LIMIT_MS);
      child.stdin.end();
      const code = await closed;
      clearTimeout(timer);
      if (stopped) throw failure(`the server did not exit ${EXIT_LIMIT_MS} ms after its input ended`);
      return { code, ms: performance.now() - start };
    },
  };
}
