// The operations of the app: the activity, the backups and the settings, on a copy of the invented library.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type {
  ActivityEntry,
  ApiError,
  BackupMade,
  BackupView,
  RestoreResult,
  SettingsView,
} from "../src/app/contract.ts";
import { INTAKE_LIMITS } from "../src/guard/intake.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { startApp, startAppOnCopy } from "./helpers/app.ts";
import { changeIndex, indexOf, printed, stateOf } from "./helpers/library-commands.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

// The template holds one backup already, the one that migrate made.
const automatic = (backups: BackupView[]) => backups.filter((backup) => backup.kind === "automatic");

test("a backup is made once while nothing changed, and a restore brings it back", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const index = indexOf(library);
  const backups = () => app.json<BackupView[]>("/api/backups");
  const restore = (name: string) => app.api(`/api/backups/${encodeURIComponent(name)}/restore`, { method: "POST" });
  assert.deepStrictEqual(automatic(await backups()), []);

  const made = await app.api("/api/backups", { method: "POST" });
  assert.equal(made.status, 201);
  const { name, reused } = (await made.json()) as BackupMade;
  assert.equal(reused, false);
  assert.deepStrictEqual(await app.json<BackupMade>("/api/backups", { method: "POST" }), { name, reused: true });
  const list = await backups();
  assert.deepStrictEqual(automatic(list).map((backup) => backup.name), [name]);
  assert.equal(list[0]!.name, name, "the newest backup is not first");
  assert.equal(list.at(-1)!.kind, "migrate");
  assert.ok(list.every((backup) => backup.bytes > 0 && !Number.isNaN(Date.parse(backup.at!))));

  const kept = stateOf(index);
  const events = await app.events();
  changeIndex(library);
  const changed = stateOf(index);
  assert.notDeepStrictEqual(changed.counts, kept.counts);
  // The timer of the app has heard of the change before the restore, so the restore is news to it.
  assert.deepStrictEqual((await events.next("library")).data, { changeId: changed.changeId });

  const bytes = readFileSync(index);
  for (const unknown of ["20200101-000000-none.sqlite", "../db/books.sqlite"]) {
    const refused = await restore(unknown);
    assert.equal(refused.status, 404, unknown);
    assert.equal(((await refused.json()) as ApiError).error.code, "not-found");
  }
  assert.ok(readFileSync(index).equals(bytes), "an unknown name touched the index");

  const result = await restore(name);
  assert.equal(result.status, 200);
  const { restored, lines } = (await result.json()) as RestoreResult;
  assert.equal(restored, name);
  assert.ok(lines.some((line) => line.startsWith("restored: ")));
  assert.deepStrictEqual(stateOf(index).counts, kept.counts);
  // A new listener first gets the last library event. It holds the restored id only when the route itself sent
  // it, because the next tick of the timer is still seconds away.
  const later = await app.events();
  assert.deepStrictEqual((await later.next("library")).data, { changeId: stateOf(index).changeId });
});

test("with no index there is no backup, and the refusal names no file of the library", async (t) => {
  const empty = await makeTempLibrary();
  writeFileSync(join(empty.dir, ".fixture-library"), "");
  const app = await startApp(t, empty.dir);
  t.after(empty.remove);

  assert.deepStrictEqual(await app.json<BackupView[]>("/api/backups"), []);
  const refused = await app.api("/api/backups", { method: "POST" });
  assert.equal(refused.status, 409);
  const { error } = (await refused.json()) as ApiError;
  // The folder of the library is left out of the sentence, and the rest of the path still names the file.
  assert.equal(error.message, `there is no index to back up (${join("<library>", "db", "books.sqlite")} does not exist)`);
  assert.equal((await app.json<SettingsView>("/api/settings")).facts.model, null);
});

test("only the three switches are written, and a key of the owner stays", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const file = join(library, "settings.json");
  const stored = () => JSON.parse(readFileSync(file, "utf8")) as object;
  const put = (body: string) =>
    app.api("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body });

  const first = await app.json<SettingsView>("/api/settings");
  assert.deepStrictEqual(first.settings, { wrapPassages: true, callLog: true, proposeQuestions: false });
  const { model, ...facts } = first.facts;
  assert.deepStrictEqual(facts, { libraryPath: library, port: app.port, backupsKept: 10, intake: INTAKE_LIMITS });
  assert.ok(model && model.model && model.dims > 0);

  writeFileSync(file, JSON.stringify({ callLog: false, mine: "kept" }));
  const answered = await put('{"wrapPassages":false}');
  assert.equal(answered.status, 200);
  const expected = { wrapPassages: false, callLog: false, proposeQuestions: false };
  assert.deepStrictEqual(((await answered.json()) as SettingsView).settings, expected);
  assert.deepStrictEqual((await app.json<SettingsView>("/api/settings")).settings, expected);
  assert.deepStrictEqual(stored(), { callLog: false, mine: "kept", wrapPassages: false });
  assert.deepStrictEqual(readdirSync(library).filter((name) => name.startsWith("settings")), ["settings.json"]);

  for (const body of ['{"other":true}', '{"wrapPassages":"no"}', "[]", "not json"]) {
    assert.equal((await put(body)).status, 400, body);
  }
  assert.deepStrictEqual(stored(), { callLog: false, mine: "kept", wrapPassages: false });

  // A file that a person is in the middle of editing is not written over.
  writeFileSync(file, "{ broken");
  assert.equal((await put('{"callLog":true}')).status, 409);
  assert.equal(readFileSync(file, "utf8"), "{ broken");
});

test("the activity holds the import, the eval and the backup, newest first", async (t) => {
  const { library, app } = await startAppOnCopy(t, template.dir);
  const notes = join(library, "tide-notes.md");
  const paragraph = "The harbour clerk writes the tide of each morning into the blue ledger, and compares it. ";
  writeFileSync(notes, `# Tide notes\n\n## The ledger\n\n${paragraph.repeat(8)}\n\n## The bell\n\n${paragraph.repeat(8)}\n`);
  printed(library, "src/cli.ts", "import", notes, "--shelf", "product");
  printed(library, "src/cli.ts", "eval");
  await app.json<BackupMade>("/api/backups", { method: "POST" });

  const list = await app.json<ActivityEntry[]>("/api/activity");
  assert.deepStrictEqual([...new Set(list.map((entry) => entry.kind))].sort(), ["backup", "eval", "import"]);
  const times = list.map((entry) => entry.at);
  assert.deepStrictEqual(times, [...times].sort().reverse());
  const job = list.find((entry) => entry.kind === "import")!;
  assert.deepStrictEqual([job.detail, job.ref.type], ["review", "job"]);
  const run = list.find((entry) => entry.kind === "eval")!;
  assert.deepStrictEqual([run.title, run.ref], ["eval run 1", { type: "run", id: "1" }]);
  assert.match(run.detail!, /^\S+: [1-9]\d* of \d+ in the first five$/);
  assert.equal(list.filter((entry) => entry.kind === "backup").length, 2);

  assert.deepStrictEqual(await app.json<ActivityEntry[]>("/api/activity?limit=1"), list.slice(0, 1));
  assert.equal((await app.api("/api/activity?limit=0")).status, 400);
});
