// What `import`, `jobs cancel` and `discard` refuse or allow, as a person runs them: a slug that would
// write outside its folder, a job whose worker was killed, and a library that was never migrated. Each case
// runs on a library of its own, with invented text.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { createJob, getJob, listJobs } from "../src/pipeline/jobs.ts";
import { buildFixtureLibrary, buildLegacyLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { dropFile, withJobs } from "./helpers/drop-and-inspect.ts";
import { cli, copyOf, killedAt, printed } from "./helpers/library-commands.ts";

let template: Awaited<ReturnType<typeof makeTempLibrary>>;
before(async () => {
  template = await makeTempLibrary();
  await buildFixtureLibrary(template.dir);
});
after(() => template.remove());

// Three short sections, one chunk each, so a kill in the middle of the embedding has work on both sides.
const FERRY_LOG = `# Ferry Log

## Lamp room

The keeper counts the spare wicks before the evening ferry.

## Rope shed

A deckhand coils the wet hawser and hangs it from the second peg.

## Tide board

The clerk chalks the low water hour on a board beside the gate.
`;

const jobRow = (library: string, id: string) => withJobs(library, (db) => getJob(db, id)!);
const jobCount = (library: string) => withJobs(library, (db) => listJobs(db).length);
const jobFolder = (library: string, id: string) => join(library, "jobs", id);
const jobIdIn = (stdout: string) => /^job (\S+)$/m.exec(stdout)![1]!;

// Every file under the library, with its size.
function sizesUnder(library: string): Record<string, number> {
  const found: Record<string, number> = {};
  for (const entry of readdirSync(library, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    found[relative(library, file)] = statSync(file).size;
  }
  return found;
}

const LETTERS = /a slug holds only lowercase letters, digits and hyphens/;
const BAD_SLUGS: [string, RegExp][] = [
  ["../../chunks/inspired", LETTERS],
  ["a/b", LETTERS],
  ["original", /cannot have the slug/],
  ["con", /device/],
  ["q".repeat(101), /at most 100 characters/],
  ["Upper", LETTERS],
];

test("a slug is checked before anything is written, also in a dry run", async (t) => {
  const library = await copyOf(t, template.dir);
  const file = dropFile(library, "ferry-log.md", FERRY_LOG);
  // The file that the first slug would write over, from the folder of a dry run or of a job.
  const known = '{"note":"an invented line that has to stay"}\n';
  const chunkFile = join(library, "chunks", "inspired.jsonl");
  mkdirSync(join(library, "chunks"), { recursive: true });
  writeFileSync(chunkFile, known);
  // Asked before the list is taken, because the first look makes the job database.
  assert.equal(jobCount(library), 0);
  const files = sizesUnder(library);

  const runs = BAD_SLUGS.flatMap(([slug, message]) =>
    [["--dry-run"], []].map((extra) => ({
      label: `${slug} ${extra.join("")}`,
      message,
      result: cli(library, "import", file, "--shelf", "alpha", "--slug", slug, ...extra),
    })),
  );

  assert.equal(readFileSync(chunkFile, "utf8"), known);
  assert.deepEqual(sizesUnder(library), files);
  assert.equal(jobCount(library), 0);
  for (const { label, message, result } of runs) {
    assert.equal(result.status, 1, label);
    assert.match(result.stderr, message, label);
    assert.match(result.stderr, /^[^\n]+\n$/, label);
  }
});

test("a file whose name gives no usable slug is refused, and --slug names it", async (t) => {
  const library = await copyOf(t, template.dir);
  const file = dropFile(library, `${"m".repeat(150)}.md`, FERRY_LOG);

  const refused = cli(library, "import", file, "--shelf", "alpha", "--dry-run");
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /^a slug has at most 100 characters, [^\n]*\n$/);

  const named = cli(library, "import", file, "--shelf", "alpha", "--slug", "short-name", "--dry-run");
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stdout, /^type: \S+\n.+/);
});

// An import whose worker killed itself in the middle of the embedding: the row says running and no worker
// is alive.
async function killedImport(t: TestContext) {
  const library = await copyOf(t, template.dir);
  const file = dropFile(library, "ferry-log.md", FERRY_LOG);
  const result = killedAt(library, "embed:mid", "import", file, "--shelf", "product");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /the worker ended early/);
  assert.match(result.stdout, /^embed: started$/m);
  const id = jobIdIn(result.stdout);
  assert.equal(jobRow(library, id).state, "running");
  assert.equal(existsSync(jobFolder(library, id)), true);
  return { library, id };
}

test("discard throws away a job whose worker was killed", async (t) => {
  const { library, id } = await killedImport(t);
  const result = cli(library, "discard", id);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(jobRow(library, id).state, "discarded");
  assert.equal(existsSync(jobFolder(library, id)), false);
});

test("jobs cancel says that a job with a killed worker is interrupted, and a resume ends it", async (t) => {
  const { library, id } = await killedImport(t);
  const canceled = cli(library, "jobs", "cancel", id);
  assert.equal(canceled.status, 0, canceled.stderr);
  assert.match(
    canceled.stdout,
    new RegExp(`^job ${id} is interrupted, so there is nothing to cancel\\. .*jobs resume ${id}\\..* discard ${id}\\n$`),
  );
  assert.equal(jobRow(library, id).state, "interrupted");

  const resumed = cli(library, "jobs", "resume", id);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(jobRow(library, id).state, "review");
});

test("jobs cancel leaves a job that waits for review, and still cancels a queued one", async (t) => {
  const library = await copyOf(t, template.dir);
  const file = dropFile(library, "ferry-log.md", FERRY_LOG);
  const waiting = jobIdIn(printed(library, "src/cli.ts", "import", file, "--shelf", "product"));
  assert.equal(
    printed(library, "src/cli.ts", "jobs", "cancel", waiting),
    `job ${waiting} is review, so there is nothing to cancel.\n`,
  );
  assert.equal(jobRow(library, waiting).state, "review");

  const queued = withJobs(library, (db) =>
    createJob(db, {
      source: {
        slug: "quay-notes",
        shelfId: "product",
        title: "Quay Notes",
        shortTitle: "Quay",
        kind: "notes",
        localOnly: false,
        licenceNote: null,
      },
      shelf: null,
      originName: "quay-notes.md",
      inputPath: dropFile(library, "quay-notes.md", FERRY_LOG),
    }),
  ).id;
  assert.equal(printed(library, "src/cli.ts", "jobs", "cancel", queued), `job ${queued}: canceled\n`);
  assert.equal(jobRow(library, queued).state, "canceled");
});

test("on a library from before the catalog tables, import and resume stop before any work", async (t) => {
  const library = await makeTempLibrary();
  t.after(library.remove);
  await buildLegacyLibrary(library.dir);
  const file = dropFile(library.dir, "ferry-log.md", FERRY_LOG);

  const refused = cli(library.dir, "import", file, "--shelf", "alpha");
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /^[^\n]*Run: node src\/cli\.ts migrate[^\n]*\n$/);
  assert.equal(jobCount(library.dir), 0);
  const jobs = join(library.dir, "jobs");
  assert.deepEqual(existsSync(jobs) ? readdirSync(jobs) : [], []);

  // A dry run needs no index, so it still tells what an import would make.
  const dry = cli(library.dir, "import", file, "--shelf", "alpha", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^type: \S+\n.+/);

  const resumed = cli(library.dir, "jobs", "resume", "no-such-job");
  assert.equal(resumed.status, 1, resumed.stdout);
  assert.equal(resumed.stderr, refused.stderr);
});
