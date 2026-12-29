// The app as a process and its answers: the address line, what runs, the error shape, the files of the screen,
// a taken port and the signals. Every file and text is invented.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ApiFailure } from "../src/app/context.ts";
import type { ApiError, AppInfo, RouteInfo } from "../src/app/contract.ts";
import { createEventHub } from "../src/app/events.ts";
import { routeList } from "../src/app/routes/system.ts";
import { createApp, errorAnswer } from "../src/app/server.ts";
import { IntakeRefused } from "../src/guard/intake.ts";
import { LIBRARY } from "../src/paths.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { rawRequest, startAppOnCopy } from "./helpers/app.ts";
import { envOf, ROOT } from "./helpers/library-commands.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

const NO_SCREEN = join(tmpdir(), `books-mcp-no-screen-${process.pid}`);
const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function temporaryFolder(t: TestContext): Promise<string> {
  const folder = await makeTempLibrary();
  t.after(folder.remove);
  return folder.dir;
}

const runCli = (library: string, args: string[], extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args], {
    encoding: "utf8",
    env: envOf(library, extra),
    timeout: 60_000,
  });

// The app without a process or a port, on the folder of this test process, which holds no library.
function inProcess(startedAt: () => string = () => "2026-01-01T00:00:00.000Z") {
  const appDb = new DatabaseSync(":memory:");
  const ctx = {
    appDb,
    events: createEventHub(),
    origin: "http://127.0.0.1:4319",
    get startedAt() {
      return startedAt();
    },
  };
  const app = createApp(ctx, { port: 4319, token: "lamp", siteDir: NO_SCREEN });
  const get = (path: string) => app.request(path, { headers: { host: "127.0.0.1:4319", authorization: "Bearer lamp" } });
  return { get, close: () => appDb.close() };
}

test("the start prints one address line with a token of 32 random bytes, new at each start", async (t) => {
  const first = await startAppOnCopy(t, template.dir);
  const second = await startAppOnCopy(t, template.dir);
  for (const { app } of [first, second]) {
    const lines = app.output().split("\n").filter((line) => line.startsWith("books-mcp app:"));
    assert.equal(lines.length, 1, app.output());
    assert.match(lines[0]!, /^books-mcp app: http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]{43}$/);
  }
  assert.notEqual(first.app.token, second.app.token);
});

test("GET /api/app has every field of AppInfo, and the route list names each route under /api once", async (t) => {
  const { app, library } = await startAppOnCopy(t, template.dir);
  const answer = await app.api("/api/app");
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
  assert.equal(answer.headers.get("referrer-policy"), "no-referrer");

  const info = (await answer.json()) as AppInfo;
  assert.equal(new Date(info.startedAt).toISOString(), info.startedAt);
  assert.equal(info.origin, app.origin);
  assert.equal(info.node, process.versions.node);
  assert.equal(info.platform, process.platform);
  assert.ok(info.rssBytes > 0);
  assert.equal(info.library.path, resolve(library));
  assert.equal(info.library.indexState, "current");
  assert.match(info.library.changeId, /^[0-9a-f-]{36}$/);
  assert.equal(info.model?.model, "fake-hash");
  assert.equal(info.model?.dtype, "none");
  assert.ok(info.model!.dims > 0);

  const routes = await app.json<RouteInfo[]>("/api/routes");
  const names = routes.map(({ method, path }) => `${method} ${path}`);
  for (const name of ["GET /api/app", "GET /api/routes", "GET /api/events"]) assert.ok(names.includes(name), name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(routes.every((route) => route.path.startsWith("/api/") && !route.path.includes("*")), names.join(", "));
});

test("the route list keeps one entry for a route with two handlers, and drops middleware and catch-alls", () => {
  const routes = [
    { method: "ALL", path: "/api/a" },
    { method: "GET", path: "/api/a" },
    { method: "GET", path: "/api/a" },
    { method: "POST", path: "/api/a" },
    { method: "GET", path: "/api/*" },
    { method: "GET", path: "*" },
    { method: "GET", path: "/other" },
  ];
  assert.deepEqual(routeList({ routes } as unknown as Parameters<typeof routeList>[0]), [
    { method: "GET", path: "/api/a" },
    { method: "POST", path: "/api/a" },
  ]);
});

test("an unknown path under /api gets 404 with the error shape, and nothing else answers it", async (t) => {
  const { app } = await startAppOnCopy(t, template.dir);
  for (const [method, path] of [["GET", "/api/nothing"], ["POST", "/api/nothing"], ["GET", "/api"], ["GET", "/api/app/"]]) {
    const answer = await app.api(path!, { method: method! });
    assert.equal(answer.status, 404, `${method} ${path}`);
    const { error } = (await answer.json()) as ApiError;
    assert.equal(error.code, "not-found");
    assert.ok(error.message.length > 0);
  }
});

test("each thrown value becomes the status and the code of the error table", () => {
  const zod = z.object({ shelf: z.string() }).safeParse({ shelf: 1 }).error!;
  const rows: [unknown, number, string, string][] = [
    [new ApiFailure(404, "not-found", "There is no job 7."), 404, "not-found", "There is no job 7."],
    [zod, 400, "bad-request", "The request does not have the expected shape."],
    [new IntakeRefused("The file is too large."), 422, "refused", "The file is too large."],
    [new Error("Run a backup first."), 409, "refused", "Run a backup first."],
    [new TypeError("a is not a function"), 500, "internal", "a is not a function"],
    [new RangeError("out of range"), 500, "internal", "out of range"],
    [new ReferenceError("b is not defined"), 500, "internal", "b is not defined"],
    [new SyntaxError("unexpected token"), 500, "internal", "unexpected token"],
    ["a thrown string", 500, "internal", "a thrown string"],
  ];
  for (const [thrown, status, code, message] of rows) {
    const answer = errorAnswer(thrown);
    const { detail, ...error } = answer.body.error;
    assert.deepEqual({ status: answer.status, error }, { status, error: { code, message } });
    if (thrown === zod) assert.ok(detail?.length === 1 && detail[0]!.startsWith("shelf: "), String(detail));
    else assert.equal(detail, undefined);
  }
  const detailed = errorAnswer(new ApiFailure(409, "refused", "Not yet.", ["one", "two"]));
  assert.deepEqual(detailed.body.error.detail, ["one", "two"]);
});

test("a refusal names a file of the library without the folder of the library", () => {
  const file = join(LIBRARY, "db", "books.sqlite");
  const { body } = errorAnswer(new ApiFailure(409, "refused", `cannot open ${file}`, [`tried ${file}`, "no path here"]));
  assert.deepEqual(body.error, {
    code: "refused",
    message: `cannot open ${join("<library>", "db", "books.sqlite")}`,
    detail: [`tried ${join("<library>", "db", "books.sqlite")}`, "no path here"],
  });
  assert.equal(errorAnswer(new Error(`the lock at ${file} is held`)).body.error.message.includes(LIBRARY), false);
});

test("a route that throws answers with the error shape, also when the value is not an Error", async () => {
  const rows: [unknown, number, string][] = [
    [new Error("Stopped."), 409, "Stopped."],
    [new Error("Not yet.", { cause: "a full disk" }), 409, "Not yet."],
    [new TypeError("a is not a function"), 500, "a is not a function"],
    ["a thrown string", 500, "a thrown string"],
    [null, 500, "null"],
    [7, 500, "7"],
  ];
  for (const [thrown, status, message] of rows) {
    const app = inProcess(() => {
      throw thrown;
    });
    const answer = await app.get("/api/app");
    assert.equal(answer.status, status, message);
    assert.equal(((await answer.json()) as ApiError).error.message, message);
    assert.equal(answer.headers.get("cache-control"), "no-store");
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
    app.close();
  }
});

test("a library without an index file is empty and names no model", async () => {
  const app = inProcess();
  const info = (await (await app.get("/api/app")).json()) as AppInfo;
  assert.deepEqual([info.library.indexState, info.library.changeId, info.model], ["empty", "", null]);
  app.close();
});

test("withIndex opens the index read-only and closes it, also when the read throws", async (t) => {
  const library = await temporaryFolder(t);
  await buildFixtureLibrary(library);
  const context = JSON.stringify(pathToFileURL(join(ROOT, "src/app/context.ts")).href);
  const script = `
    import assert from "node:assert/strict";
    import { withIndex } from ${context};
    let kept;
    withIndex((db) => {
      kept = db;
      assert.throws(() => db.exec("delete from meta"), /readonly/);
    });
    assert.throws(() => kept.prepare("select 1"), /not open/);
    assert.throws(() => withIndex((db) => { kept = db; throw new Error("stop"); }), /stop/);
    assert.throws(() => kept.prepare("select 1"), /not open/);
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: envOf(library) });
  assert.equal(run.status, 0, run.stderr);
});

test("a hub hears of the change id at the next call after it moved, and only then", async (t) => {
  const library = await temporaryFolder(t);
  await buildFixtureLibrary(library);
  const module = (name: string) => JSON.stringify(pathToFileURL(join(ROOT, "src", name)).href);
  const script = `
    import assert from "node:assert/strict";
    import { announceLibrary, rememberLibrary } from ${module("app/context.ts")};
    import { createEventHub } from ${module("app/events.ts")};
    import { DB_PATH, openIndex, touchChangeId } from ${module("db.ts")};
    const events = createEventHub();
    const seen = [];
    events.subscribe((event) => seen.push(event));
    rememberLibrary(events);
    announceLibrary(events);
    assert.deepEqual(seen, []);
    const db = openIndex(DB_PATH);
    const changeId = touchChangeId(db);
    db.close();
    announceLibrary(events);
    announceLibrary(events);
    assert.deepEqual(seen, [{ type: "library", key: "library", data: { changeId } }]);
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: envOf(library) });
  assert.equal(run.status, 0, run.stderr);
});

test("with no screen, every page path gets the built-in page with the policy and no script", async (t) => {
  const { app } = await startAppOnCopy(t, template.dir, { args: ["--site", NO_SCREEN] });
  for (const path of ["/", "/library", "/index.html"]) {
    const answer = await fetch(`${app.origin}${path}`);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.headers.get("content-security-policy"), POLICY);
    assert.equal(answer.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(answer.headers.get("cache-control"), "no-cache");
    const page = await answer.text();
    assert.match(page, /screen is not built yet/);
    assert.doesNotMatch(page, /<script|style=/i);
  }
  const head = await fetch(app.origin, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-security-policy"), POLICY);
  assert.equal(await head.text(), "");
});

test("a site folder serves its files, and no path reaches a file outside of it", async (t) => {
  const outer = join(await temporaryFolder(t), "outer");
  const site = join(outer, "inner", "site");
  mkdirSync(join(site, "assets"), { recursive: true });
  writeFileSync(join(site, "index.html"), "<!doctype html><title>lamp room</title>\n");
  writeFileSync(join(site, "assets", "app.js"), "export const lamp = 1;\n");
  writeFileSync(join(outer, "package.json"), '{ "note": "the harbour key" }\n');
  // A junction needs no rights on Windows, and elsewhere the type of a link is ignored.
  symlinkSync(outer, join(site, "away"), "junction");
  const { app } = await startAppOnCopy(t, template.dir, { args: ["--site", site] });
  const host = `127.0.0.1:${app.port}`;
  const get = (path: string) => rawRequest(app.port, { path, headers: { host } });

  const served: [string, string, RegExp][] = [
    ["/", "text/html; charset=utf-8", /lamp room/],
    ["/some/page", "text/html; charset=utf-8", /lamp room/],
    ["/assets/app.js", "text/javascript; charset=utf-8", /const lamp/],
  ];
  for (const [path, type, text] of served) {
    const answer = await get(path);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.headers["content-type"], type, path);
    assert.equal(answer.headers["content-security-policy"], POLICY, path);
    assert.match(answer.body, text, path);
    assert.equal(answer.headers["cache-control"], type.startsWith("text/html") ? "no-cache" : undefined, path);
  }

  const refused = ["/missing.js", "/..%2f..%2fpackage.json", "/away/package.json", "/a%00.js", "/%zz.js"];
  for (const path of refused) {
    const answer = await get(path);
    assert.equal(answer.status, 404, `${path} answered ${answer.status}: ${answer.body}`);
    assert.doesNotMatch(answer.body, /harbour key/, path);
    assert.equal(answer.headers["content-security-policy"], POLICY, path);
  }
  // The Node server of Hono refuses this spelling of `..` by itself.
  const dots = await get("/%2e%2e/package.json");
  assert.notEqual(dots.status, 200);
  assert.doesNotMatch(dots.body, /harbour key/);
});

test("a second start on a taken port says so, ends with code 1 and opens no database", async (t) => {
  const { app } = await startAppOnCopy(t, template.dir);
  const library = await temporaryFolder(t);
  const second = runCli(library, ["app", "--port", String(app.port), "--no-open"]);
  assert.equal(second.status, 1, second.stdout + second.stderr);
  assert.equal(
    second.stderr.trim(),
    `port ${app.port} is taken. Another start of the app may be running: open its link, or stop it first. ` +
      "Another port: node src/cli.ts app --port <n>",
  );
  assert.equal(second.stdout, "");
  assert.ok(!existsSync(join(library, "db", "app.sqlite")));
});

test("a port that is no port stops the command", async (t) => {
  const library = await temporaryFolder(t);
  for (const port of ["abc", "70000", ""]) {
    const run = runCli(library, ["app", `--port=${port}`, "--no-open"]);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.equal(run.stderr.trim(), `--port takes a number from 0 to 65535, not "${port}"`);
  }
});

test("only the app command loads the app server, which names itself as the actor and loads no model", async (t) => {
  const folder = await temporaryFolder(t);
  const hook = join(folder, "loaded.mjs");
  writeFileSync(
    hook,
    [
      'import { registerHooks } from "node:module";',
      "registerHooks({",
      "  load(url, context, next) {",
      '    if (url.includes("/src/app/") || url.includes("huggingface")) process.stdout.write(`loaded ${url}\\n`);',
      "    return next(url, context);",
      "  },",
      "});",
      // The environment at the time of the address line is what a process of the app would inherit.
      "const log = console.log;",
      "console.log = (...parts) => { process.stdout.write(`actor ${process.env.BOOKS_MCP_ACTOR}\\n`); log(...parts); };",
    ].join("\n"),
  );
  const env = { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`, BOOKS_MCP_ACTOR: "" };
  const { app } = await startAppOnCopy(t, template.dir, { env });
  assert.match(app.output(), /loaded .*\/src\/app\/server\.ts/);
  assert.match(app.output(), /^actor app$/m);
  assert.doesNotMatch(app.output(), /huggingface/);
  const usage = runCli(folder, [], env);
  assert.match(usage.stderr, /^usage: [\s\S]*node src\/cli\.ts app \[--port <n>\] \[--no-open\]/);
  assert.doesNotMatch(usage.stdout, /loaded /);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  // Windows has no signals: a kill ends a process there before it can do anything.
  test(`${signal} ends the app with code 0, also with an open event stream`, { skip: process.platform === "win32" }, async (t) => {
    const { app } = await startAppOnCopy(t, template.dir);
    const events = await app.events();
    await events.next("hello");
    const exited = once(app.child, "exit");
    app.child.kill(signal);
    assert.deepEqual(await exited, [0, null], app.output());
    await assert.rejects(events.next(), /before the stream ended/);
  });
}
