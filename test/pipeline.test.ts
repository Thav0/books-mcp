// Jobs that run: detect, convert, chunk and embed on invented files, with kills, cancels and bad input.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import AdmZip from "adm-zip";
import type { Stage, StageContext } from "../src/pipeline/types.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { openAppDatabase } = await import("../src/db.ts");
const { claimJob, createJob, getJob, jobDir, requestCancel } = await import("../src/pipeline/jobs.ts");
const { runJob, STAGES } = await import("../src/pipeline/runner.ts");
const { srtToMarkdown } = await import("../src/ingest/srt-to-md.ts");
const { runJobProcess } = await import("./helpers/job-runs.ts");
const { assertKilled, printed } = await import("./helpers/library-commands.ts");

const db = openAppDatabase();
after(async () => {
  db.close();
  await library.remove();
});

const MARKDOWN = `${[
  "# Harbour Log",
  "## Lamps",
  "Trim the wick at dusk and note the weather in the blue ledger.",
  "<!-- t=00:01:05 -->\nThe foghorn answers twice when the tide turns.",
  "## Ropes",
  // Longer than one chunk, so the splitter runs too.
  "Coil the hawser sunwise and hang it dry. ".repeat(120).trim(),
].join("\n\n")}\n`;

const UNREADABLE =
  "this file cannot be read: a source is an EPUB, a PDF, a Word document (DOCX), a web page (HTML), a Markdown text, or SRT or VTT subtitles";
const ALL_STAGES = [
  "start detect",
  "done detect",
  "start convert",
  "done convert",
  "start chunk",
  "done chunk",
  "start embed",
  "done embed",
  "start index",
  "done index",
  "start guard",
  "done guard",
];

// The dropped files live in a folder of their own, outside every folder that the pipeline knows.
function drop(name: string, data: string | Buffer): string {
  const folder = join(library.dir, "dropped");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), data);
  return join(folder, name);
}

function newJob(slug: string, inputPath: string, converter?: string) {
  return createJob(db, {
    settings: converter === undefined ? {} : { converter },
    source: {
      slug,
      shelfId: "product",
      title: "Harbour Log",
      shortTitle: "Harbour",
      kind: "notes",
      localOnly: true,
      licenceNote: null,
    },
    shelf: null,
    originName: "Harbour Log",
    inputPath,
  });
}

const filesOf = (id: string) => readdirSync(jobDir(id)).sort();
const readJobFile = (id: string, name: string) => readFileSync(join(jobDir(id), name));
const jsonOf = (id: string, name: string) => JSON.parse(readJobFile(id, name).toString("utf8"));
// Which converter made the Markdown of a job. The rest of convert.json has its tests in convert-stage.test.ts.
const madeBy = (id: string) => {
  const { converter, converterVersion } = jsonOf(id, "convert.json");
  return { converter, converterVersion };
};
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

const eventsOf = (id: string) =>
  (
    db.prepare("select kind, data_json from job_events where job_id = ? order by id").all(id) as {
      kind: string;
      data_json: string;
    }[]
  ).map((row) => ({ kind: row.kind, ...JSON.parse(row.data_json) }));

// The files of the old scripts and of the live index, with what is in them.
function oldFolders(): string[] {
  return ["raw", "markdown", "chunks", "db"].flatMap((folder) => {
    const dir = join(library.dir, folder);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((name) => statSync(join(dir, name)).isFile() && (folder !== "db" || name.startsWith("books.sqlite")))
      .sort()
      .map((name) => `${folder}/${name} ${sha256(readFileSync(join(dir, name)))}`);
  });
}

function makeEpub(): Buffer {
  const zip = new AdmZip();
  const add = (name: string, text: string) => zip.addFile(name, Buffer.from(text, "utf8"));
  add("mimetype", "application/epub+zip");
  add(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
     <rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  );
  add(
    "book.opf",
    `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
     <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">harbour-log</dc:identifier>
     <dc:title>Harbour Log</dc:title><dc:language>en</dc:language></metadata>
     <manifest><item id="c1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest>
     <spine><itemref idref="c1"/></spine></package>`,
  );
  add(
    "chapter.xhtml",
    `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Lamps</title></head>
     <body><p class="chap">CHAPTER ONE</p><p class="chapt">Lamps</p><p>Trim the wick at dusk.</p></body></html>`,
  );
  return zip.toBuffer();
}

test("a Markdown file runs to review in its job folder and touches nothing else", async (t) => {
  const before = oldFolders();
  // The name says text and the content decides.
  const job = newJob("harbour-log", drop("Harbour Log.txt", MARKDOWN));
  const run = await runJobProcess(library.dir, job.id);
  assert.deepEqual(run.result, { state: "review" }, run.stderr);
  assert.deepEqual(run.stages, ALL_STAGES);

  assert.deepEqual(filesOf(job.id), [
    "convert.json",
    "detect.json",
    "guard.json",
    "harbour-log.f32",
    "harbour-log.ids",
    "harbour-log.jsonl",
    "harbour-log.md",
    "harbour-log.profile.json",
    "harbour-log.quality.json",
    "index.json",
    "original.md",
    "source.json",
  ]);
  const hash = sha256(MARKDOWN);
  assert.deepEqual(jsonOf(job.id, "detect.json"), {
    type: "markdown",
    ext: "md",
    bytes: Buffer.byteLength(MARKDOWN),
    sha256: hash,
  });
  assert.deepEqual(jsonOf(job.id, "source.json"), {
    source: job.source,
    shelf: null,
    jobId: job.id,
    originName: "Harbour Log",
    originSha256: hash,
    settings: {},
  });
  assert.deepEqual(madeBy(job.id), { converter: "markdown", converterVersion: null });
  assert.equal(readJobFile(job.id, "original.md").toString("utf8"), MARKDOWN);
  assert.equal(readJobFile(job.id, "harbour-log.md").toString("utf8"), MARKDOWN);

  // The old command, on the same Markdown under the same slug, in a library of its own.
  const old = await makeTempLibrary();
  t.after(old.remove);
  mkdirSync(join(old.dir, "markdown"));
  writeFileSync(join(old.dir, "markdown", "harbour-log.md"), MARKDOWN);
  printed(old.dir, "src/ingest/chunk.ts", "harbour-log");
  const expected = readFileSync(join(old.dir, "chunks", "harbour-log.jsonl"));
  assert.ok(expected.toString("utf8").split("\n").length > 3);
  assert.ok(readJobFile(job.id, "harbour-log.jsonl").equals(expected));

  assert.deepEqual(oldFolders(), before);
  const { state, stage, error } = getJob(db, job.id)!;
  assert.deepEqual({ state, stage, error }, { state: "review", stage: "guard", error: null });
  assert.deepEqual(
    eventsOf(job.id),
    ALL_STAGES.map((line) => ({ kind: line.split(" ")[0], stage: line.split(" ")[1] })),
  );
});

test("an SRT text is found by its first cue and becomes Markdown with timestamps", async () => {
  // A byte order mark and Windows line ends, as subtitle files often have.
  const srt = `${String.fromCharCode(0xfeff)}${[
    "1",
    "00:00:01,000 --> 00:00:03,000",
    "The lantern is lit.",
    "",
    "2",
    "00:00:09,500 --> 00:00:11,000",
    "The ferry leaves at ten.",
    "",
  ].join("\r\n")}`;
  const job = newJob("harbour-talk", drop("talk.md", srt));
  const run = await runJobProcess(library.dir, job.id);
  assert.deepEqual(run.result, { state: "review" }, run.stderr);
  assert.equal(jsonOf(job.id, "detect.json").type, "srt");
  assert.deepEqual(madeBy(job.id), { converter: "srt", converterVersion: null });
  const markdown = readJobFile(job.id, "harbour-talk.md").toString("utf8");
  assert.equal(markdown, srtToMarkdown(srt, "Harbour Log"));
  assert.match(markdown, /<!-- t=00:00:09 -->\nThe ferry leaves at ten\./);
});

const hasPandoc = spawnSync("pandoc", ["--version"]).status === 0;

test(
  "an EPUB becomes Markdown with pandoc, and the old command writes the same",
  { skip: hasPandoc ? false : "pandoc is not installed" },
  async (t) => {
    const epub = makeEpub();
    const job = newJob("harbour-book", drop("book.bin", epub), "pandoc");
    const run = await runJobProcess(library.dir, job.id);
    assert.deepEqual(run.result, { state: "review" }, run.stderr);
    assert.deepEqual(filesOf(job.id), [
      "convert.json",
      "detect.json",
      "guard.json",
      "harbour-book.f32",
      "harbour-book.ids",
      "harbour-book.jsonl",
      "harbour-book.md",
      "harbour-book.profile.json",
      "harbour-book.quality.json",
      "index.json",
      "original.epub",
      "source.json",
    ]);
    const { converter, converterVersion } = jsonOf(job.id, "convert.json");
    assert.equal(converter, "pandoc");
    assert.match(converterVersion, /^\d+\.\d+/);
    const markdown = readJobFile(job.id, "harbour-book.md");
    assert.match(markdown.toString("utf8"), /^## CHAPTER ONE: Lamps$/m);

    const old = await makeTempLibrary();
    t.after(old.remove);
    const input = join(old.dir, "harbour-book.epub");
    writeFileSync(input, epub);
    const output = join(old.dir, "markdown", "harbour-book.md");
    assert.equal(printed(old.dir, "src/ingest/epub-to-md.ts", input), `rewrote 1 html files, wrote ${output}\n`);
    assert.ok(readFileSync(output).equals(markdown));
    assert.ok(existsSync(join(old.dir, "tmp", "harbour-book.fixed.epub")));
  },
);

// A search path with no program in it, so that nothing that the machine has installed is found.
function noPrograms(): Record<string, string> {
  const empty = join(library.dir, "no-programs");
  mkdirSync(empty, { recursive: true });
  return { PATH: empty };
}

test("an EPUB on a machine without pandoc runs with the built-in converter", async () => {
  const job = newJob("no-pandoc", drop("no-pandoc.epub", makeEpub()));
  const run = await runJobProcess(library.dir, job.id, noPrograms());
  assert.deepEqual(run.result, { state: "review" }, run.stderr);
  assert.equal(jsonOf(job.id, "convert.json").converter, "epub");
});

test("an EPUB that asks for pandoc on a machine without it fails with one plain line", async () => {
  const job = newJob("wants-pandoc", drop("wants-pandoc.epub", makeEpub()), "pandoc");
  const run = await runJobProcess(library.dir, job.id, noPrograms());
  assert.deepEqual(run.result, { state: "failed", error: "Pandoc is not installed" }, run.stderr);
});

test("a file that cannot be read fails with one plain line and can be claimed again", async () => {
  const zip = new AdmZip();
  zip.addFile("notes.txt", Buffer.from("lamp oil"));
  const cases: [string, Buffer, string][] = [
    ["nul-bytes", Buffer.from("lamp\0oil"), UNREADABLE],
    ["plain-zip", zip.toBuffer(), UNREADABLE],
    ["bad-utf8", Buffer.from([0x6c, 0xc3, 0x28]), UNREADABLE],
    ["no-text", Buffer.from("# Lamps\n\n## Wicks\n"), "this source has no text to search: it gives no chunk"],
  ];
  for (const [slug, data, error] of cases) {
    const job = newJob(slug, drop(`${slug}.md`, data));
    const run = await runJobProcess(library.dir, job.id);
    assert.deepEqual(run.result, { state: "failed", error }, run.stderr);
    assert.equal(getJob(db, job.id)!.state, "failed");
    assert.equal(getJob(db, job.id)!.error, error);
    assert.deepEqual(eventsOf(job.id).at(-1), { kind: "failed", stage: getJob(db, job.id)!.stage, error });
    assert.equal(claimJob(db, job.id), true);
  }
});

for (const [point, finished] of [
  ["convert:before-rename", 1],
  ["chunk:before-rename", 2],
] as const) {
  test(`a run killed at ${point} goes on from the finished stages`, async () => {
    const input = drop("killed.md", MARKDOWN);
    const clean = newJob("harbour-log", input);
    assert.deepEqual((await runJobProcess(library.dir, clean.id)).result, { state: "review" });

    const job = newJob("harbour-log", input);
    assertKilled(await runJobProcess(library.dir, job.id, { BOOKS_MCP_FAIL_AT: point }));
    assert.equal(getJob(db, job.id)!.state, "running");
    // The kill left the half made output under its temporary name.
    assert.equal(filesOf(job.id).filter((name) => name.endsWith(".tmp")).length, 1);

    const again = await runJobProcess(library.dir, job.id);
    assert.deepEqual(again.interrupted, [job.id]);
    assert.deepEqual(again.result, { state: "review" }, again.stderr);
    const skipped = ["skip detect", "skip convert"].slice(0, finished);
    assert.deepEqual(again.stages, [...skipped, ...ALL_STAGES.slice(finished * 2)]);

    assert.deepEqual(filesOf(job.id), filesOf(clean.id));
    for (const name of filesOf(clean.id)) {
      // source.json names its job, and guard.json says when it was made and how long it took. Nothing else may differ.
      const textOf = (id: string) => readJobFile(id, name).toString("utf8").replace(/"(at|ms)": [^,\n]+/g, '"$1": 0');
      assert.equal(textOf(job.id), textOf(clean.id).replace(clean.id, job.id), name);
    }
  });
}

const neverWritten = (ctx: StageContext) => [join(ctx.dir, "never-written")];
const EXTRA_STAGES: Record<string, Stage> = {
  "broken-stage": { name: "index", outputs: neverWritten, run: async () => {} },
  "finished-stage": {
    name: "index",
    outputs: neverWritten,
    isDone: () => true,
    run: async () => {
      throw new Error("a stage that was done ran again");
    },
  },
};

// The runner in this process, for what a worker cannot be told: to cancel or abort at the moment a stage
// starts, or to run one more stage.
async function runHere(id: string, option: string) {
  assert.equal(claimJob(db, id), true);
  const extra = EXTRA_STAGES[option];
  if (extra) STAGES.push(extra);
  const abort = new AbortController();
  const stages: string[] = [];
  try {
    const result = await runJob(db, id, {
      signal: abort.signal,
      report: () => {},
      onStage(stage, status) {
        stages.push(`${status} ${stage}`);
        if (status !== "start") return;
        if (option === `cancel-at:${stage}` || option === `stop-at:${stage}`) requestCancel(db, id);
        if (option === `abort-at:${stage}` || option === `stop-at:${stage}`) abort.abort();
      },
    });
    return { result, stages };
  } finally {
    if (extra) STAGES.pop();
  }
}

test("a cancel or an abort ends the run, and a stage that stopped for it did not fail", async () => {
  const input = drop("stopped.md", MARKDOWN);
  for (const [option, state, after] of [
    ["cancel-at:convert", "canceled", 4],
    // A converter looks at the signal before it reads, so the convert stage starts and does not end.
    ["abort-at:convert", "interrupted", 3],
    ["cancel-at:chunk", "canceled", 6],
    // The embed stage looks at the signal, so it starts and does not end.
    ["abort-at:embed", "interrupted", 7],
    ["stop-at:embed", "canceled", 7],
  ] as const) {
    const job = newJob("harbour-log", input);
    const run = await runHere(job.id, option);
    assert.deepEqual(run.result, { state }, option);
    assert.equal(getJob(db, job.id)!.state, state);
    assert.equal(getJob(db, job.id)!.error, null);
    assert.deepEqual(run.stages, ALL_STAGES.slice(0, after));
    // The files of the finished stages stay.
    assert.equal(filesOf(job.id).includes("harbour-log.md"), after >= 4);
    assert.equal(filesOf(job.id).includes("harbour-log.jsonl"), after >= 6);

    const again = await runJobProcess(library.dir, job.id);
    assert.deepEqual(again.result, { state: "review" }, again.stderr);
    assert.equal(again.stages[0], "skip detect");
  }
});

test("a stage has to write its outputs, unless it says by itself that it is done", async () => {
  const input = drop("stages.md", MARKDOWN);
  const broken = newJob("harbour-log", input);
  assert.deepEqual((await runHere(broken.id, "broken-stage")).result, {
    state: "failed",
    error: "the index stage did not write never-written",
  });

  const finished = newJob("harbour-log", input);
  const run = await runHere(finished.id, "finished-stage");
  assert.deepEqual(run.result, { state: "review" });
  assert.deepEqual(run.stages, [...ALL_STAGES, "skip index"]);
});

test("a job runs only after it was claimed", async () => {
  const job = newJob("harbour-log", drop("unclaimed.md", MARKDOWN));
  const hooks = { report: () => {}, signal: new AbortController().signal };
  await assert.rejects(runJob(db, job.id, hooks), /a job is claimed before it runs, and this one is queued/);
  await assert.rejects(runJob(db, "no-such-job", hooks), /there is no job/);
  assert.equal(existsSync(jobDir(job.id)), false);
});

test("a byte order mark at the start of a Markdown file does not hide its first heading", async () => {
  const marked = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(MARKDOWN, "utf8")]);
  const job = newJob("harbour-mark", drop("marked.md", marked));
  const run = await runJobProcess(library.dir, job.id);
  assert.deepEqual(run.result, { state: "review" }, run.stderr);
  // The copy keeps the bytes that were dropped, and the Markdown of the job starts at the heading.
  assert.deepEqual(readJobFile(job.id, "original.md"), marked);
  assert.equal(readJobFile(job.id, "harbour-mark.md").toString("utf8"), MARKDOWN);
  const [first] = readJobFile(job.id, "harbour-mark.jsonl").toString("utf8").split("\n");
  assert.deepEqual(JSON.parse(first!).headings, ["Harbour Log", "Lamps"]);
});
