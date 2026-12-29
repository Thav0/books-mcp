// The app server: the checks on every request, the one error shape, and the start and stop of the process. It
// listens on 127.0.0.1 only, and every start has its own token.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { openAppDatabase } from "../db.ts";
import { IntakeRefused } from "../guard/intake.ts";
import { LIBRARY } from "../paths.ts";
import { announceLibrary, ApiFailure, rememberLibrary, type AppContext } from "./context.ts";
import type { ApiError } from "./contract/common.ts";
import { createEventHub } from "./events.ts";
import { registerRoutes } from "./routes/index.ts";
import { staticHandler } from "./static.ts";

const LIBRARY_CHECK_MS = 5000;

export type AppOptions = { port: number; token: string; siteDir: string };

// A sentence of the library can name a file by its full path. The screen may be shown to other people, so the
// folder of the library is left out, and what comes after it still says which file is meant.
const withoutLibrary = (text: string) => text.replaceAll(LIBRARY, "<library>");

const failure = (status: number, code: string, message: string, detail?: string[]) => ({
  status,
  body: {
    error: { code, message: withoutLibrary(message), ...(detail ? { detail: detail.map(withoutLibrary) } : {}) },
  } satisfies ApiError,
});

// These are mistakes in the code. Any other Error is a stop of the library, whose one sentence a person can
// act on.
const BUGS = [TypeError, RangeError, ReferenceError, SyntaxError];

export function errorAnswer(thrown: unknown): { status: number; body: ApiError } {
  if (thrown instanceof ApiFailure) return failure(thrown.status, thrown.code, thrown.message, thrown.detail);
  if (thrown instanceof z.ZodError) {
    const detail = thrown.issues.map((issue) => `${issue.path.map(String).join(".") || "request"}: ${issue.message}`);
    return failure(400, "bad-request", "The request does not have the expected shape.", detail);
  }
  if (thrown instanceof IntakeRefused) return failure(422, "refused", thrown.message);
  if (thrown instanceof Error && !BUGS.some((kind) => thrown instanceof kind)) {
    return failure(409, "refused", thrown.message);
  }
  return failure(500, "internal", thrown instanceof Error ? thrown.message : String(thrown));
}

function errorResponse(thrown: unknown): Response {
  const { status, body } = errorAnswer(thrown);
  return Response.json(body, { status });
}

const isApi = (path: string) => path === "/api" || path.startsWith("/api/");

// Hono hands a thrown value that is no Error to the error handler inside an Error of its own, which holds
// the value as its cause and, for a string, as its message.
function thrownOf(error: Error): unknown {
  const { cause, message } = error;
  const wrapped = "cause" in error && !(cause instanceof Error) && message === (typeof cause === "string" ? cause : "");
  return wrapped ? cause : error;
}

// The headers of every answer.
const answerHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  c.res.headers.set("x-content-type-options", "nosniff");
  c.res.headers.set("referrer-policy", "no-referrer");
  if (isApi(c.req.path)) c.res.headers.set("cache-control", "no-store");
};

// A page of another site can point its own name at 127.0.0.1, and then the browser sends that name.
function hostCheck(hosts: string[]): MiddlewareHandler {
  return async (c, next) => {
    if (!hosts.includes(c.req.header("host") ?? "")) {
      return errorResponse(new ApiFailure(403, "host", "This address is not the one of the app."));
    }
    await next();
  };
}

function originCheck(origins: string[]): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && !origins.includes(origin)) {
      return errorResponse(new ApiFailure(403, "origin", "This request came from another page, so it was refused."));
    }
    await next();
  };
}

// Only the header counts: a token in the address or in a cookie is never read.
function tokenCheck(token: string): MiddlewareHandler {
  const expected = Buffer.from(`Bearer ${token}`);
  return async (c, next) => {
    const given = Buffer.from(c.req.header("authorization") ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      const message =
        "This tab does not belong to this start of the app. Open the link that the app printed when it started.";
      return errorResponse(new ApiFailure(403, "token", message));
    }
    await next();
  };
}

// The app with its checks and routes. It starts nothing, so a test can call `app.request` on it.
export function createApp(ctx: AppContext, { port, token, siteDir }: AppOptions): Hono {
  const app = new Hono();
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  app.use("*", answerHeaders);
  app.use("*", hostCheck(hosts));
  // The router's own match decides what is under /api, so no spelling of an address gets past these two.
  app.use("/api/*", originCheck(hosts.map((host) => `http://${host}`)));
  app.use("/api/*", tokenCheck(token));
  app.onError((error) => errorResponse(thrownOf(error)));
  registerRoutes(app, ctx);
  app.all("/api/*", () => {
    throw new ApiFailure(404, "not-found", "There is no such route.");
  });
  app.get("*", staticHandler(siteDir));
  return app;
}

function listen(fetch: (request: Request) => Response | Promise<Response>, port: number) {
  return new Promise<{ server: Server; port: number }>((resolve, reject) => {
    const server = serve({ fetch, hostname: "127.0.0.1", port }, (info) => {
      resolve({ server, port: info.port });
    }) as Server;
    server.on("error", reject);
  });
}

// Each system has its own program for this. A failure is no stop of the app, because the link is printed.
function openBrowser(address: string): void {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open", address]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", address]
        : ["xdg-open", address];
  const child = spawn(command!, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

// A read that fails while another process writes the index is tried again at the next tick.
function quietly(work: () => void): void {
  try {
    work();
  } catch {}
}

export async function runApp({ port, open, siteDir }: { port: number; open: boolean; siteDir: string }): Promise<void> {
  // The processes that the app starts inherit it.
  process.env.BOOKS_MCP_ACTOR = "app";
  const token = randomBytes(32).toString("base64url");
  // The port comes first, so a second start opens no database and starts no timer.
  let app: Hono;
  const listening = await listen((request) => app.fetch(request), port).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE") throw error;
    throw new Error(
      `port ${port} is taken. Another start of the app may be running: open its link, or stop it first. ` +
        "Another port: node src/cli.ts app --port <n>",
    );
  });
  const { server } = listening;
  const origin = `http://127.0.0.1:${listening.port}`;
  const events = createEventHub();
  const appDb = openAppDatabase();
  app = createApp({ appDb, events, origin, startedAt: new Date().toISOString() }, { port: listening.port, token, siteDir });

  quietly(() => rememberLibrary(events));
  const timer = setInterval(() => quietly(() => announceLibrary(events)), LIBRARY_CHECK_MS);
  timer.unref();

  const stop = () => {
    clearInterval(timer);
    server.close();
    // An event stream never ends by itself, so its connection is cut.
    server.closeAllConnections();
    appDb.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  const address = `${origin}/#token=${token}`;
  console.log(`books-mcp app: ${address}`);
  if (open && process.stdout.isTTY) openBrowser(address);
}
