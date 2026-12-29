// The search server as a client program meets it: started as a process of its own and asked over its standard
// input, one JSON message a line. No text of a passage leaves this file.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ConnectTest } from "./contract/connect.ts";

export type ServerCommand = { command: string; args: string[]; env: Record<string, string> };

type ServerTool = { name: string; description: string };
type Reply = { id?: number; result?: Record<string, unknown> };
type Step = ConnectTest["rows"][number]["step"];

const STEP_MS = 20_000;
// How long a server gets to end after its input ended, before it is ended by force.
const END_MS = 2_000;
const QUERY = "how do we check this connection";

// A stop whose sentence is written here, so an answer never shows what another program wrote.
class ProbeStop extends Error {}

function startClient({ command, args, env }: ServerCommand, stepMs: number) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map<number, (reply: Reply | null) => void>();
  let ended = false;
  let lastId = 0;

  const exited = new Promise<void>((resolve) => {
    const done = () => {
      ended = true;
      for (const answer of waiting.values()) answer(null);
      resolve();
    };
    child.on("close", done);
    // A command that cannot start reports an error and has no process id.
    child.on("error", () => {
      if (child.pid === undefined) done();
    });
  });
  // A write to a server that has ended must not stop the app.
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", (line) => {
    // A line that is no JSON message is not an answer.
    try {
      const reply = JSON.parse(line) as Reply;
      waiting.get(reply.id!)?.(reply);
    } catch {}
  });

  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method: string, params: object) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++lastId;
      const settle = (reply: Reply | null | "late") => {
        clearTimeout(timer);
        waiting.delete(id);
        if (reply === "late") reject(new ProbeStop(`the server gave no answer in ${stepMs / 1000} seconds`));
        else if (!reply) reject(new ProbeStop("the server ended before it answered"));
        else if (!reply.result) reject(new ProbeStop(`the server answered ${method} with an error`));
        else resolve(reply.result);
      };
      const timer = setTimeout(() => settle("late"), stepMs);
      waiting.set(id, settle);
      if (ended) settle(null);
      else send({ id, method, params });
    });

  return {
    async initialize(): Promise<string> {
      const result = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "books-mcp-app", version: "0.1.0" },
      });
      send({ method: "notifications/initialized" });
      return typeof result.instructions === "string" ? result.instructions : "";
    },
    async tools(): Promise<ServerTool[]> {
      const result = await request("tools/list", {});
      return (result.tools ?? []) as ServerTool[];
    },
    // Only the number of passages is kept. Each one starts with its Source line, and no other answer does.
    async search(tool: string): Promise<number> {
      const result = await request("tools/call", { name: tool, arguments: { query: QUERY } });
      if (result.isError) throw new ProbeStop("the search answered with an error");
      const content = (result.content ?? []) as { text?: string }[];
      return content.filter((block) => block.text?.startsWith("Source: ")).length;
    },
    async end(): Promise<void> {
      child.stdin.end();
      const late = setTimeout(() => child.kill("SIGKILL"), END_MS);
      await exited;
      clearTimeout(late);
    },
  };
}

// What a client is told when it connects: the instructions and the tools.
export async function askServer(server: ServerCommand, stepMs = STEP_MS) {
  const client = startClient(server, stepMs);
  try {
    return { instructions: await client.initialize(), tools: await client.tools() };
  } finally {
    await client.end();
  }
}

const counted = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

// The three steps of the connection test. After a step that fails, the later ones are not run.
export async function probeServer(server: ServerCommand, stepMs = STEP_MS): Promise<ConnectTest> {
  const client = startClient(server, stepMs);
  const rows: ConnectTest["rows"] = [];
  let failed = false;
  const step = async (name: Step, run: () => Promise<string>) => {
    if (failed) {
      rows.push({ step: name, ok: false, ms: 0, detail: "not run" });
      return;
    }
    const start = performance.now();
    const ms = () => Math.round(performance.now() - start);
    try {
      const detail = await run();
      rows.push({ step: name, ok: true, ms: ms(), detail });
    } catch (error) {
      failed = true;
      rows.push({ step: name, ok: false, ms: ms(), detail: error instanceof ProbeStop ? error.message : "the step failed" });
    }
  };

  let tools: ServerTool[] = [];
  try {
    await step("start", async () => {
      await client.initialize();
      return "started";
    });
    await step("tools", async () => {
      tools = await client.tools();
      return counted(tools.length, "tool");
    });
    await step("search", async () => {
      const search = tools.find((tool) => tool.name.startsWith("search_"));
      if (!search) throw new ProbeStop("there is no search tool to try, because the library has no shelf yet");
      return counted(await client.search(search.name), "passage");
    });
  } finally {
    await client.end();
  }
  return { rows };
}
