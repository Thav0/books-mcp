// What the guard does to `node src/cli.ts promote <id>`: a block or a warning keeps the source out of the
// live index until the owner accepts it with a note, a guard result of an older state is measured again
// first, and a note covers only what the owner could read. Also the `guard` command. All text is invented.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Acceptance } from "../src/pipeline/promote.ts";
import type { GuardResult } from "../src/quality/guard.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { assertKilled, cli, copyOf, indexOf, inspect, killedAt, printed, stateOf } from "./helpers/library-commands.ts";
import { bookRows, jobOf } from "./helpers/promote-commands.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

const LOST = "hawser splice bollard";

// Eight short sections that are all about one golden question of the fixture, so the passage that the
// question expects leaves the top 5.
const CROWD = `# Rope Diary\n\n${Array.from(
  { length: 8 },
  (_, i) => `## Splice ${i + 1}\n\nhawser splice bollard, hawser splice bollard, entry ${i + 1}.`,
).join("\n\n")}\n`;

// Two chunks without the words of any guard query or golden question of the fixture.
const SHORT_NOTES = `# Harbour Notes

## Slipway

The harbour master paints the slipway rail green before the autumn regatta.

## Chart room

The mate rolls each old chart and ties it with a blue ribbon in the chart room.
`;

// Its first section answers a guard query of the product shelf.
const NIGHT_LOG = `# Night Log

## Sandbar watch

The night keeper marks the ebb neap sandbar on a slate before the ferry leaves.

## Kettle

The cook fills the copper kettle and hangs the ladle beside the stove.
`;

function importToReview(library: string, slug: string, markdown: string) {
  const folder = join(library, "dropped");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${slug}.md`);
  writeFileSync(file, markdown);
  const result = cli(library, "import", file, "--shelf", "product");
  assert.equal(result.status, 0, result.stderr);
  return { id: /^job (\S+)$/m.exec(result.stdout)![1]!, stdout: result.stdout };
}

const command = (library: string, ...args: string[]) => printed(library, "src/cli.ts", ...args);
const questionsOf = (library: string) => join(library, "eval", "questions.jsonl");
const readJson = <T>(file: string) => JSON.parse(readFileSync(file, "utf8")) as T;
const guardOf = (library: string, id: string) => readJson<GuardResult>(join(library, "jobs", id, "guard.json"));
const acceptedOf = (library: string, id: string) => readJson<Acceptance[]>(join(library, "jobs", id, "accepted.json"));
const backupsOf = (library: string) =>
  existsSync(join(library, "backups"))
    ? readdirSync(join(library, "backups")).filter((name) => name.endsWith(".sqlite") && !name.startsWith("migrate-"))
    : [];

test("a source that takes a golden answer is not promoted until the owner accepts what the guard found", async (t) => {
  const library = await copyOf(t, template.dir);
  const { id, stdout } = importToReview(library, "rope-diary", CROWD);
  // The import ends with what the guard found, and with the way to accept it.
  assert.match(stdout, /^guard: 1 blocks, \d+ warnings, /m);
  assert.match(stdout, new RegExp(`^  block golden-lost \\[product\\] "${LOST}": `, "m"));
  assert.ok(stdout.includes(`node src/cli.ts promote ${id} --accept "`), stdout);
  const old = stateOf(indexOf(library));

  const refused = cli(library, "promote", id);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, new RegExp(`^  block golden-lost \\[product\\] "${LOST}": `, "m"));
  const line = refused.stderr.trimEnd();
  assert.match(line, /^the guard found 1 block and \d+ warnings? that are not accepted, so nothing was promoted\. /);
  assert.ok(!line.includes("\n") && line.includes(`promote ${id} --accept "`), refused.stderr);
  assert.deepEqual(stateOf(indexOf(library)), old);
  assert.deepEqual(backupsOf(library), []);
  assert.deepEqual([jobOf(library, id).state, jobOf(library, id).error], ["review", line]);

  // The same lines at any later time, and nothing of them says that the owner agreed.
  const shown = command(library, "guard", id);
  assert.match(shown, new RegExp(`^  block golden-lost \\[product\\] "${LOST}": `, "m"));
  assert.ok(!shown.includes("accepted"), shown);

  // A yes needs a reason.
  const empty = cli(library, "promote", id, "--accept", " ");
  assert.equal(empty.status, 1, empty.stdout);
  assert.match(empty.stderr, /^--accept takes a note /);
  assert.deepEqual(stateOf(indexOf(library)), old);
  assert.equal(existsSync(join(library, "jobs", id, "accepted.json")), false);

  const note = "the question gets the label of the new source";
  const promoted = command(library, "promote", id, "--accept", note);
  assert.match(promoted, /^guard: \d+ findings accepted by the owner, so the promote goes on$/m);
  assert.match(promoted, /^promoted: rope-diary, \d+ chunks, /m);
  assert.ok(bookRows(indexOf(library), "rope-diary") > 0);
  assert.deepEqual([jobOf(library, id).state, jobOf(library, id).error], ["done", null]);

  // The record of the yes: the note, and the findings that it was about.
  const stops = guardOf(library, id).findings.filter((finding) => finding.level !== "note");
  const [acceptance, ...more] = acceptedOf(library, id);
  assert.deepEqual(more, []);
  assert.equal(acceptance!.note, note);
  assert.equal(acceptance!.keys.length, stops.length);
  // A key starts with the rule, the shelf and the query, and goes on with the sentence and the list.
  const start = JSON.stringify(["golden-lost", "product", LOST]).slice(0, -1);
  assert.ok(acceptance!.keys.some((key) => key.startsWith(`${start},`)));
  assert.match(command(library, "guard", id), new RegExp(`^accepted \\S+, ${stops.length} findings: ${note}$`, "m"));
});

test("a golden question that is added after the guard passed is measured by the promote, and its block stops it", async (t) => {
  const library = await copyOf(t, template.dir);
  const all = readFileSync(questionsOf(library), "utf8").split("\n").filter(Boolean);
  const lost = all.filter((row) => row.includes(LOST));
  assert.equal(lost.length, 1);
  // Without that question nothing says which passage the new source pushes out.
  writeFileSync(questionsOf(library), `${all.filter((row) => !lost.includes(row)).join("\n")}\n`);
  const { id } = importToReview(library, "rope-diary", CROWD);
  const first = guardOf(library, id);
  assert.equal(first.blocks, 0);

  appendFileSync(questionsOf(library), `${lost[0]}\n`);
  const old = stateOf(indexOf(library));
  // The note is about what the owner could read, and the new block was not among it.
  const refused = cli(library, "promote", id, "--accept", "read, and fine");
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, /^guard run again: /m);
  assert.match(refused.stdout, new RegExp(`^  block golden-lost \\[product\\] "${LOST}": `, "m"));
  assert.match(refused.stderr, /^the guard found 1 block and \d+ warnings? that are not accepted, so nothing was promoted\. /);
  assert.deepEqual(stateOf(indexOf(library)), old);
  assert.deepEqual(backupsOf(library), []);
  assert.equal(jobOf(library, id).state, "review");
  const second = guardOf(library, id);
  assert.equal(second.blocks, 1);
  assert.notEqual(second.questionsSha256, first.questionsSha256);

  // Now the block is on disk for the owner to read, so the next note covers it and nothing is measured again.
  const promoted = command(library, "promote", id, "--accept", "the passage lives in the new source now");
  assert.ok(!promoted.includes("guard run again"), promoted);
  assert.match(promoted, /^promoted: rope-diary, /m);
  assert.ok(bookRows(indexOf(library), "rope-diary") > 0);
});

test("a block that says the copy is wrong is not opened by any note", async (t) => {
  const library = await copyOf(t, template.dir);
  const { id } = importToReview(library, "harbour-notes", SHORT_NOTES);
  // One chunk of the source leaves the guard copy, and a new guard query makes the promote measure again.
  inspect(join(library, "tmp", `guard-${id}.sqlite`), (db) => db.prepare("delete from chunks where id = 'harbour-notes#1'").run());
  appendFileSync(join(library, "eval", "guard-queries.jsonl"), `${JSON.stringify({ query: "copper kettle ladle", shelf: "product" })}\n`);
  const old = stateOf(indexOf(library));

  // The first note comes before the owner could read the block, and the second one after it.
  for (const note of ["first look", "second look"]) {
    const refused = cli(library, "promote", id, "--accept", note);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stdout, /^  block row-count \[product\]: /m);
    assert.match(
      refused.stderr,
      /^the guard found 1 block and \d+ warnings? that stand in the way, and a row-count or vector-changed block cannot be accepted with a note: /,
    );
    assert.deepEqual(stateOf(indexOf(library)), old);
  }
  assert.equal(existsSync(join(library, "jobs", id, "accepted.json")), false);
  assert.deepEqual(backupsOf(library), []);
  assert.equal(jobOf(library, id).state, "review");
});

test("a source that changes nothing for the others goes live with no note", async (t) => {
  const library = await copyOf(t, template.dir);
  const { id, stdout } = importToReview(library, "harbour-notes", SHORT_NOTES);
  assert.match(stdout, /^guard: 0 blocks, 0 warnings, /m);
  assert.match(stdout, /^guard: nothing stands in the way of a promote$/m);
  assert.ok(stdout.includes(`node src/cli.ts promote ${id}. `), stdout);

  const promoted = command(library, "promote", id);
  assert.match(promoted, /^guard: 0 blocks, 0 warnings, /m);
  assert.ok(!promoted.includes("guard run again") && !promoted.includes("accepted"), promoted);
  assert.equal(bookRows(indexOf(library), "harbour-notes"), 2);
  assert.equal(existsSync(join(library, "jobs", id, "accepted.json")), false);
});

test("the questions of a source that leaves the library stop counting, and count again when it is back", async (t) => {
  const library = await copyOf(t, template.dir);
  appendFileSync(questionsOf(library), `${JSON.stringify({ question: "slipway rail regatta", book: "harbour-notes" })}\n`);
  const bytes = readFileSync(questionsOf(library));
  const measured = () => {
    const lines = command(library, "eval").split("\n");
    return {
      hybrid: /^hybrid: recall@5 = (\d+\/\d+) /.exec(lines.find((line) => line.startsWith("hybrid: recall@5"))!)![1],
      waiting: lines.find((line) => line.includes("not count")),
    };
  };
  const without = { hybrid: "11/12", waiting: "1 question does not count: its source is not in the library" };
  const withIt = { hybrid: "12/13", waiting: undefined };
  assert.deepEqual(measured(), without);

  const first = importToReview(library, "harbour-notes", SHORT_NOTES);
  // The question of the new source is shown with its place on the copy, and it never stands in the way.
  assert.match(first.stdout, /^  new source, "slipway rail regatta": rank 1$/m);
  const backup = /^backup made: (\S+)$/m.exec(command(library, "promote", first.id))![1]!;
  assert.deepEqual(measured(), withIt);

  // The source leaves the library with the backup of before it.
  command(library, "restore", backup);
  assert.equal(bookRows(indexOf(library), "harbour-notes"), 0);
  assert.deepEqual(measured(), without);

  // The same file with the same slug, as a new job.
  const second = importToReview(library, "harbour-notes", SHORT_NOTES);
  assert.notEqual(second.id, first.id);
  command(library, "promote", second.id);
  assert.deepEqual(measured(), withIt);
  assert.ok(readFileSync(questionsOf(library)).equals(bytes), "the question file has changed");
});

test("guard replay judges two saved snapshots as an import into the shelf that is named", async (t) => {
  const library = await copyOf(t, template.dir);
  printed(library, "src/snapshot.ts", "save", "before-night");
  const { id } = importToReview(library, "night-log", NIGHT_LOG);
  // A warning alone keeps the source out as well.
  const refused = cli(library, "promote", id);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /^the guard found 0 blocks and [1-9]\d* warnings? that are not accepted, so nothing was promoted\. /);
  assert.equal(bookRows(indexOf(library), "night-log"), 0);
  command(library, "promote", id, "--accept", "the new passage answers the query");
  printed(library, "src/snapshot.ts", "save", "after-night");

  // As what it was: a source of the product shelf that takes first place for a query of that shelf.
  const own = command(library, "guard", "replay", "before-night", "after-night", "--shelf", "product").split("\n");
  assert.match(own[0]!, /^replay of before-night against after-night, as an import into "product": \d+ queries in both$/);
  assert.match(own[1]!, /^guard: 0 blocks, [1-9]\d* warnings, \d+ notes$/);
  assert.ok(own.some((line) => line.startsWith('  warn shelf-top5-moved [product] "ebb neap sandbar": ')), own.join("\n"));
  assert.ok(own.some((line) => /^ {4}after: {2}night-log#0 /.test(line)), own.join("\n"));

  // Read as an import into another shelf, the same move is a vector list that must not change.
  const other = command(library, "guard", "replay", "before-night", "after-night", "--shelf", "ai").split("\n");
  assert.match(other[1]!, /^guard: [1-9]\d* blocks, /);
  assert.ok(other.some((line) => line.startsWith('  block vector-changed [product] "ebb neap sandbar": ')), other.join("\n"));

  // A snapshot against itself has nothing to say.
  const same = command(library, "guard", "replay", "before-night", "before-night", "--shelf", "product").split("\n");
  assert.equal(same[1], "guard: 0 blocks, 0 warnings, 0 notes");

  for (const [args, message] of [
    [[], /^usage: node src\/cli\.ts guard /],
    [["replay", "before-night", "after-night"], /^usage: node src\/cli\.ts guard /],
    [["replay", "before-night", "no-such", "--shelf", "product"], /^there is no snapshot "no-such"\./],
    [["replay", "../x", "after-night", "--shelf", "product"], /^"\.\.\/x" is not the name of a snapshot\n$/],
    [["00000000-0000-4000-8000-000000000000"], /^there is no job "00000000-0000-4000-8000-000000000000"\n$/],
  ] as const) {
    const result = cli(library, "guard", ...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
  }
});

test("a note for one lost answer does not open a second one with the same words", async (t) => {
  const library = await copyOf(t, template.dir);
  const { id } = importToReview(library, "rope-diary", CROWD);
  const block = guardOf(library, id).findings.find((f) => f.rule === "golden-lost")!;
  assert.ok(block.message.includes('"shape-up"'), block.message);
  // The owner adds the same question for another book whose passage was in that top 5 too.
  const other = block.before!.map((chunk) => chunk.split("#")[0]!).find((book) => book !== "shape-up")!;
  command(library, "questions", "add", LOST, "--book", other);
  const old = stateOf(indexOf(library));

  const refused = cli(library, "promote", id, "--accept", "the first book may lose it");

  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, /^guard run again: /m);
  // The block that the note could not know of is on screen now, by the name of its source.
  assert.ok(refused.stdout.includes(`the expected passage of "${other}"`), refused.stdout);
  assert.match(refused.stderr, /^the guard found 1 block and \d+ warnings? that are not accepted, so nothing was promoted\. /);
  assert.deepEqual(stateOf(indexOf(library)), old);

  // Both blocks were on screen before this note, so it covers both.
  assert.match(command(library, "promote", id, "--accept", "the second book may lose it too"), /^promoted: rope-diary, /m);
});

const swapHalves = (file: string) => {
  const bytes = readFileSync(file);
  const half = bytes.length / 2;
  writeFileSync(file, Buffer.concat([bytes.subarray(half), bytes.subarray(0, half)]));
};

test("vectors that changed after the guard measured are staged and measured again before they go live", async (t) => {
  const library = await copyOf(t, template.dir);
  const { id } = importToReview(library, "harbour-notes", SHORT_NOTES);
  const file = join(library, "jobs", id, "harbour-notes.f32");
  swapHalves(file);

  const out = command(library, "promote", id);

  assert.match(out, /^staged again: /m);
  assert.match(out, /^guard run again: /m);
  assert.match(out, /^promoted: harbour-notes, 2 chunks/m);
  const live = inspect(indexOf(library), (db) => {
    const vector = db.prepare("select embedding from chunks_vec where id = ?");
    return [0, 1].map((i) => vector.get(`harbour-notes#${i}`) as { embedding: Uint8Array });
  });
  assert.ok(Buffer.concat(live.map((row) => Buffer.from(row.embedding))).equals(readFileSync(file)));
});

test("a chunk file that was broken after the guard stops the promote, and no line of it is quoted", async (t) => {
  const library = await copyOf(t, template.dir);
  const { id } = importToReview(library, "harbour-notes", SHORT_NOTES);
  const file = join(library, "jobs", id, "harbour-notes.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").replace('"text":"', '"text":'));
  const old = stateOf(indexOf(library));

  const refused = cli(library, "promote", id);

  assert.equal(refused.status, 1, refused.stdout);
  const said = `${refused.stdout}${refused.stderr}${jobOf(library, id).error}`;
  assert.ok(!/harbour master|slipway|regatta|ribbon/.test(said), said);
  assert.deepEqual(stateOf(indexOf(library)), old);
});

test("a promote that was killed while it staged again stages once more, and is not held by a half made copy", async (t) => {
  const library = await copyOf(t, template.dir);
  const { id } = importToReview(library, "harbour-notes", SHORT_NOTES);
  const copy = join(library, "tmp", `guard-${id}.sqlite`);
  rmSync(copy);
  // The kill comes inside the load into the new copy: the copy is there, and the source is not in it.
  assertKilled(killedAt(library, "load:in-transaction", "promote", id));
  assert.equal(existsSync(copy), true);
  assert.equal(existsSync(join(library, "jobs", id, "index.json")), false);

  const out = command(library, "promote", id);

  assert.match(out, /^staged again: /m);
  assert.match(out, /^promoted: harbour-notes, 2 chunks/m);
});

test("a write of an older embed script, which does not move the change id, still makes the promote stage and measure again", async (t) => {
  const library = await copyOf(t, template.dir);
  const { id } = importToReview(library, "harbour-notes", SHORT_NOTES);
  const before = stateOf(indexOf(library));
  appendFileSync(join(library, "markdown", "shape-up.md"), "\n\n## Added later\n\nA walnut barometer hangs in the pantry of the lodge.\n");
  printed(library, "src/ingest/chunk.ts", "shape-up");
  printed(library, "test/old-server/embed.ts", "shape-up");
  const after = stateOf(indexOf(library));
  assert.equal(after.changeId, before.changeId);
  assert.notDeepEqual(after.counts, before.counts);

  const out = command(library, "promote", id);

  assert.match(out, /^staged again: /m);
  assert.match(out, /^guard run again: /m);
  // The chunk that the older script added is still there beside the new source.
  const held = inspect(
    indexOf(library),
    (db) => db.prepare("select count(*) as n from chunks where text like '%walnut barometer%'").get() as { n: number },
  );
  assert.equal(held.n, 1);
});
