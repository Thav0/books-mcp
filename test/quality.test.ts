// The quality report of a source: what it counts, that it shows no text, and the two ways a person gets
// it, in an import and in a dry run.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Chunk } from "../src/ingest/chunk.ts";
import { formatStructure, structureOf } from "../src/convert/structure.ts";
import { formatQualityReport, qualityReport } from "../src/quality/report.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { openAppDatabase } = await import("../src/db.ts");
const { chunkMarkdown } = await import("../src/ingest/chunk.ts");
const { jobDir } = await import("../src/pipeline/jobs.ts");
const { sections } = await import("./helpers/job-runs.ts");
const { cli, killedAt } = await import("./helpers/library-commands.ts");

after(() => library.remove());

// A word that only the texts hold, so a report that prints a text is found out.
const MARKER = "quillwort";
const UNDER = ["Harbour Log", "Ropes"];
const DEEP = ["Harbour Log", "Lamps", "Wicks"];
const MADE: [tokens: number, headings: string[], text: string][] = [
  [10, [], "one"],
  [49, ["Harbour Log"], "two"],
  [20, ["Harbour Log", "Table of Contents"], "three"],
  [50, ["Harbour Log", "Indexing strategies"], "four"],
  [1000, DEEP, "five"],
  [1200, DEEP, "six"],
  [100, ["ABOUT THE AUTHOR"], "seven"],
  [100, UNDER, "Same   words\nhere"],
  [100, UNDER, "same words here"],
  [200, UNDER, "other"],
  [200, UNDER, "other"],
  [200, UNDER, "Other"],
];
const CHUNKS: Chunk[] = MADE.map(([tokens, headings, text], i) => ({
  id: `harbour#${i}`,
  book: "harbour",
  headings,
  text: `${MARKER} ${text}`,
  timestamp: null,
  tokens,
}));

test("the report counts sizes, headings, front matter and repeated texts", () => {
  assert.deepEqual(qualityReport(CHUNKS), {
    chunks: 12,
    tokens: { total: 3229, min: 10, median: 100, average: 269, max: 1200 },
    tiny: { limit: 50, count: 3, ids: ["harbour#0", "harbour#1", "harbour#2"] },
    oversized: { limit: 1000, count: 1, ids: ["harbour#5"] },
    headingDepth: { "0": 1, "1": 2, "2": 7, "3": 2 },
    frontMatter: { count: 2, headings: ["Table of Contents", "ABOUT THE AUTHOR"] },
    duplicates: { groups: 2, chunks: 5 },
    estimatedEmbedSeconds: 1.2,
  });
  assert.equal(qualityReport(CHUNKS, 4).estimatedEmbedSeconds, 3);

  const many = Array.from({ length: 25 }, (_, i) => ({ ...CHUNKS[0]!, id: `tiny#${i}`, headings: [`Index ${i}`] }));
  const cut = qualityReport(many);
  assert.deepEqual([cut.tiny.count, cut.tiny.ids.length], [25, 20]);
  assert.deepEqual([cut.frontMatter.count, cut.frontMatter.headings.length], [25, 20]);
});

test("the printed report names ids and headings and never a text", () => {
  const printedReport = formatQualityReport(qualityReport(CHUNKS)).join("\n");
  assert.ok(printedReport.includes("harbour#5"), printedReport);
  assert.ok(printedReport.includes("Table of Contents"), printedReport);
  assert.ok(!printedReport.toLowerCase().includes(MARKER), printedReport);
});

function drop(dir: string, name: string, data: string): string {
  const folder = join(dir, "dropped");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), data);
  return join(folder, name);
}

const dryFolders = (dir: string) =>
  existsSync(join(dir, "tmp")) ? readdirSync(join(dir, "tmp")).filter((name) => name.startsWith("dry-")) : [];

// The files of the live index, with what is in them.
const indexFiles = () =>
  readdirSync(join(library.dir, "db"))
    .filter((name) => name.startsWith("books.sqlite"))
    .sort()
    .map((name) => `${name} ${createHash("sha256").update(readFileSync(join(library.dir, "db", name))).digest("hex")}`);

// How many rows each table of app.sqlite holds.
function appRows(): string[] {
  const db = openAppDatabase();
  try {
    const tables = db.prepare("select name from sqlite_schema where type = 'table' order by name").all() as { name: string }[];
    return tables.map(({ name }) => `${name} ${(db.prepare(`select count(*) as n from "${name}"`).get() as { n: number }).n}`);
  } finally {
    db.close();
  }
}

test("an import prints the report once the chunks are made, and keeps it in the job folder", () => {
  const run = cli(library.dir, "import", drop(library.dir, "harbour-report.md", sections(3)), "--shelf", "product");
  assert.equal(run.status, 0, run.stderr);
  const id = /^job (\S+)$/m.exec(run.stdout)![1]!;
  const chunks = readFileSync(join(jobDir(id), "harbour-report.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Chunk);
  const report = JSON.parse(readFileSync(join(jobDir(id), "harbour-report.quality.json"), "utf8"));
  assert.deepEqual(report, qualityReport(chunks));
  assert.ok(run.stdout.includes(`chunk: done\n${formatQualityReport(report).join("\n")}\n`), run.stdout);
});

test("the report is there before the chunk file has its name", () => {
  const file = drop(library.dir, "harbour-kill.md", sections(2));
  const run = killedAt(library.dir, "chunk:before-rename", "import", file, "--shelf", "product");
  const dir = jobDir(/^job (\S+)$/m.exec(run.stdout)![1]!);
  assert.equal(existsSync(join(dir, "harbour-kill.jsonl")), false, run.stderr);
  assert.ok(existsSync(join(dir, "harbour-kill.quality.json")), run.stderr);
});

// What a dry run of this Markdown has to print.
const dryOutput = async (markdown: string, slug: string) => {
  const report = formatQualityReport(qualityReport(await chunkMarkdown(markdown, slug)));
  return `${["type: markdown", ...formatStructure(structureOf(markdown)), ...report].join("\n")}\n`;
};

test("a dry run prints the type and the report, and leaves no job, no folder and no change", async (t) => {
  const markdown = sections(3);
  const file = drop(library.dir, "harbour-dry.md", markdown);
  const before = { rows: appRows(), index: indexFiles() };
  const run = cli(library.dir, "import", file, "--shelf", "product", "--dry-run");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, await dryOutput(markdown, "harbour-dry"));
  assert.deepEqual({ rows: appRows(), index: indexFiles() }, before);
  assert.deepEqual(dryFolders(library.dir), []);

  // A library that has nothing yet: the marker is all that is in it.
  const bare = await makeTempLibrary();
  t.after(bare.remove);
  writeFileSync(join(bare.dir, ".fixture-library"), "");
  const first = cli(bare.dir, "import", drop(bare.dir, "harbour-dry.md", markdown), "--shelf", "harbour", "--dry-run");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, await dryOutput(markdown, "harbour-dry"));
  assert.equal(existsSync(join(bare.dir, "db")), false);
  assert.deepEqual(dryFolders(bare.dir), []);
});

test("a dry run of a file that cannot be read says so in one line and leaves no folder", () => {
  const file = drop(library.dir, "harbour-nul.md", "lamp\0oil");
  const run = cli(library.dir, "import", file, "--shelf", "product", "--dry-run");
  assert.equal(run.status, 1);
  assert.equal(
    run.stderr,
    "this file cannot be read: a source is an EPUB, a PDF, a Word document (DOCX), a web page (HTML), a Markdown text, or SRT or VTT subtitles\n",
  );
  assert.deepEqual(dryFolders(library.dir), []);
});
