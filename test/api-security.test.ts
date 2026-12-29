// The checks on every request of the app: the Host header, the Origin header and the token of the start.
import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import type { ApiError, RouteInfo } from "../src/app/contract.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { rawRequest, startAppOnCopy } from "./helpers/app.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

const WRONG_TOKEN = "This tab does not belong to this start of the app. Open the link that the app printed when it started.";

const accessControl = (headers: Record<string, unknown>) =>
  Object.keys(headers).filter((name) => name.startsWith("access-control"));

// One start of the app and every route it lists. The list itself is the one route read before the checks.
async function setUp(t: TestContext) {
  const { app } = await startAppOnCopy(t, template.dir);
  const routes = await app.json<RouteInfo[]>("/api/routes");
  const host = `127.0.0.1:${app.port}`;
  const authorization = `Bearer ${app.token}`;
  return { app, routes, host, authorization };
}

test("every route refuses a wrong host, a foreign origin and a request without the token in its header", async (t) => {
  const { app, routes, host, authorization } = await setUp(t);
  assert.ok(routes.some((route) => route.method === "GET" && route.path === "/api/events"), "the list holds the stream");
  for (const { method, path } of routes) {
    const address = path.replace(/:\w+/g, "x");
    const cases: [string, string, string, Record<string, string>][] = [
      ["a wrong host", "host", address, { host: "evil.example", authorization }],
      ["a foreign origin", "origin", address, { host, origin: "http://evil.example", authorization }],
      ["no token", "token", address, { host }],
      ["a token in the address", "token", `${address}?token=${app.token}`, { host }],
      ["a token in a cookie", "token", address, { host, cookie: `token=${app.token}` }],
      ["a wrong token", "token", address, { host, authorization: `Bearer ${"A".repeat(app.token.length)}` }],
    ];
    for (const [name, code, target, headers] of cases) {
      const answer = await rawRequest(app.port, { method, path: target, headers });
      const what = `${method} ${path} with ${name} answered ${answer.status}: ${answer.body}`;
      assert.equal(answer.status, 403, what);
      const { error } = JSON.parse(answer.body) as ApiError;
      assert.equal(error.code, code, what);
      if (code === "token") assert.equal(error.message, WRONG_TOKEN);
      assert.deepEqual(accessControl(answer.headers), [], what);
      assert.equal(answer.headers["x-content-type-options"], "nosniff", what);
      assert.equal(answer.headers["referrer-policy"], "no-referrer", what);
      assert.equal(answer.headers["cache-control"], "no-store", what);
    }
  }
});

test("no spelling of an address under /api gets past the checks, and a preflight gets no permission", async (t) => {
  const { app, host } = await setUp(t);
  for (const path of ["/api", "/api/", "/%61pi/app", "/api/%61pp", "/api/nothing"]) {
    const answer = await rawRequest(app.port, { path, headers: { host } });
    assert.equal(answer.status, 403, `${path} answered ${answer.status}: ${answer.body}`);
  }
  const preflight = await rawRequest(app.port, {
    method: "OPTIONS",
    path: "/api/app",
    headers: { host, origin: "http://evil.example", "access-control-request-method": "GET" },
  });
  assert.deepEqual(accessControl(preflight.headers), []);
  assert.equal(preflight.status, 403);
});

test("the name localhost with its own origin passes, and a static path needs the right host", async (t) => {
  const { app, authorization } = await setUp(t);
  const headers = { host: `localhost:${app.port}`, origin: `http://localhost:${app.port}`, authorization };
  const own = await rawRequest(app.port, { path: "/api/app", headers });
  assert.equal(own.status, 200, own.body);
  assert.deepEqual(accessControl(own.headers), []);

  for (const host of ["evil.example", `127.0.0.1:${app.port + 1}`, "127.0.0.1", `evil.example:${app.port}`]) {
    const answer = await rawRequest(app.port, { path: "/", headers: { host } });
    assert.equal(answer.status, 403, `${host} answered ${answer.status}`);
    assert.equal((JSON.parse(answer.body) as ApiError).error.code, "host");
  }
});
