// The connect page: what a client program is told, the cards to copy, the call log and a test of the
// connection. No route reads or writes a file of another program.
import { resolve } from "node:path";
import type { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../../db.ts";
import { INSTRUCTIONS_LIMIT } from "../../mcp.ts";
import { LIBRARY } from "../../paths.ts";
import { readSettings } from "../../settings.ts";
import { clientCards } from "../client-cards.ts";
import type { AppContext } from "../context.ts";
import type { CallRow, ConnectInfo, ConnectTest } from "../contract/connect.ts";
import { askServer, probeServer } from "../mcp-probe.ts";

const SERVER_SCRIPT = resolve(import.meta.dirname, "../../server.ts");
const DAY_MS = 24 * 60 * 60 * 1000;

const limitQuery = z.coerce
  .number()
  .int()
  .min(1)
  .default(50)
  .transform((limit) => Math.min(limit, 500));

function serverCommand(): ConnectInfo["server"] {
  return {
    name: "product-books",
    command: process.execPath,
    args: [SERVER_SCRIPT],
    // A client program starts the server from a folder of its own, so the library is given as a full path.
    env: process.env.BOOKS_MCP_HOME ? { BOOKS_MCP_HOME: LIBRARY } : {},
  };
}

// The newest call comes first.
const latestCalls = (appDb: Db, limit: number) =>
  appDb
    .prepare(
      `select id, at, client_name as clientName, client_version as clientVersion, tool, query, book,
              limit_n as "limit", hits, ms
       from mcp_calls order by id desc limit ?`,
    )
    .all(limit) as CallRow[];

async function connectInfo(appDb: Db): Promise<ConnectInfo> {
  const server = serverCommand();
  const { instructions, tools } = await askServer(server);
  const since = new Date(Date.now() - DAY_MS).toISOString();
  const { calls } = appDb.prepare("select count(*) as calls from mcp_calls where at >= ?").get(since) as {
    calls: number;
  };
  return {
    server,
    tools: tools.map(({ name, description }) => ({ name, description, chars: description.length })),
    instructions: { text: instructions, chars: instructions.length, limit: INSTRUCTIONS_LIMIT },
    clients: clientCards(server),
    lastCall: latestCalls(appDb, 1)[0] ?? null,
    callsLastDay: calls,
    callLog: readSettings().callLog,
  };
}

export function registerConnectRoutes(api: Hono, ctx: AppContext): void {
  api.get("/api/connect", async (c) => c.json((await connectInfo(ctx.appDb)) satisfies ConnectInfo));
  api.get("/api/connect/calls", (c) =>
    c.json(latestCalls(ctx.appDb, limitQuery.parse(c.req.query("limit"))) satisfies CallRow[]),
  );
  api.delete("/api/connect/calls", (c) => {
    ctx.appDb.prepare("delete from mcp_calls").run();
    return c.body(null, 204);
  });
  api.post("/api/connect/test", async (c) => c.json((await probeServer(serverCommand())) satisfies ConnectTest));
}
