// What an import refuses: the type a file looks like, a name that lies, a file that is too large and an
// archive that lies about itself. Every file and every text here is invented.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { makeZip, type ZipEntrySpec } from "./fixtures/archives.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";
import { makePdf, SAMPLE } from "./fixtures/pdf.ts";

const library = await makeTempLibrary();
await buildFixtureLibrary(library.dir);
process.env.BOOKS_MCP_HOME = library.dir;
const { openAppDatabase } = await import("../src/db.ts");
const { checkArchive, checkFileSize, checkName, INTAKE_LIMITS, IntakeRefused } = await import("../src/guard/intake.ts");
const { detectStage, detectType, EXTENSIONS, readDetected } = await import("../src/pipeline/detect.ts");
const { createJob, getJob, jobDir } = await import("../src/pipeline/jobs.ts");
const { runJobProcess } = await import("./helpers/job-runs.ts");

const db = openAppDatabase();
after(async () => {
  db.close();
  await library.remove();
});

const MB = 1024 * 1024;
const MIMETYPE: ZipEntrySpec = { name: "mimetype", data: "application/epub+zip" };
const WORD: ZipEntrySpec[] = [
  { name: "[Content_Types].xml", data: "<Types/>", method: 8 },
  { name: "word/document.xml", data: "<document/>", method: 8 },
];
const EPUB = makeZip([MIMETYPE, { name: "chapter.xhtml", data: "<p>Trim the wick at dusk.</p>", method: 8 }]);
const PDF = Buffer.from(makePdf(SAMPLE));
const SRT = "1\n00:00:01,000 --> 00:00:03,000\nThe lantern is lit.\n";

// The whole sentence, and never a path of the machine that the test runs on.
function refused(sentence: string) {
  return (error: unknown) => {
    assert.ok(error instanceof IntakeRefused, String(error));
    assert.equal(error.message, sentence);
    assert.ok(!error.message.includes(library.dir), error.message);
    return true;
  };
}

const limits = (changed: Partial<typeof INTAKE_LIMITS>) => ({ ...INTAKE_LIMITS, ...changed });

test("detectType names each of the seven types from a small buffer of that type", () => {
  const cases: [string, Buffer][] = [
    ["epub", EPUB],
    ["epub", makeZip([{ ...MIMETYPE, method: 8 }])],
    ["pdf", PDF],
    ["docx", makeZip(WORD)],
    ["html", Buffer.from('<?xml version="1.0"?>\n<HTML lang="en"><body>Lamps</body></HTML>')],
    ["markdown", Buffer.from("# Lamps\n\nTrim the wick at dusk.\n")],
    ["srt", Buffer.from(SRT)],
    ["vtt", Buffer.from(`${String.fromCharCode(0xfeff)}\r\nWEBVTT\r\n\r\n00:01.000 --> 00:02.000\r\nLamps.\r\n`)],
    ["vtt", Buffer.from("WEBVTT - the harbour talk\n")],
  ];
  for (const [type, data] of cases) assert.equal(detectType(data), type, data.subarray(0, 40).toString("latin1"));
  assert.equal(detectType(Buffer.from("WEBVTTX\n")), "markdown");
  // Other bytes in front of the mark of a PDF are fine in a file that is no text, up to 1,024 bytes.
  const pdfAfter = (bytes: number) => Buffer.concat([Buffer.alloc(bytes), Buffer.from("%PDF-1.4\n")]);
  assert.equal(detectType(pdfAfter(1019)), "pdf");
  assert.equal(detectType(pdfAfter(1020)), null);
  // A text that quotes the mark stays a text.
  assert.equal(detectType(Buffer.from("# The header of a PDF\n\nSuch a file starts with %PDF-1.7.\n")), "markdown");
  assert.equal(detectType(Buffer.from(`${" ".repeat(1019)}%PDF-1.4\n`)), "markdown");
  assert.deepEqual(Object.keys(EXTENSIONS).sort(), ["docx", "epub", "html", "markdown", "pdf", "srt", "vtt"]);
});

test("detectType gives null for another zip, a NUL byte and bytes that are not UTF-8", () => {
  const cases: [string, Buffer][] = [
    ["a plain zip", makeZip([{ name: "notes.txt", data: "lamp oil" }])],
    ["a zip with half of a Word document", makeZip([WORD[0]!])],
    ["a zip with another mimetype", makeZip([{ name: "mimetype", data: "application/zip" }])],
    // Detection runs before the limits, so it must not unpack an entry like this one.
    ["a huge mimetype", makeZip([{ ...MIMETYPE, data: `application/epub+zip${" ".repeat(MB)}`, method: 8 }])],
    ["a huge stored mimetype", makeZip([{ ...MIMETYPE, data: `application/epub+zip${" ".repeat(MB)}` }])],
    ["a cut off zip", EPUB.subarray(0, 40)],
    ["a NUL byte", Buffer.from("lamp\0oil")],
    ["bytes that are not UTF-8", Buffer.from([0x6c, 0xc3, 0x28])],
  ];
  for (const [label, data] of cases) assert.equal(detectType(data), null, label);
});

test("a README that starts with a div is Markdown, and a page with a comment before its doctype is HTML", () => {
  assert.equal(detectType(Buffer.from('<div align="center">\n<h1>Harbour</h1>\n</div>\n\n# Harbour\n')), "markdown");
  assert.equal(detectType(Buffer.from("<!-- saved page -->\n<!-- twice -->\n<!DOCTYPE html>\n<html></html>\n")), "html");
  assert.equal(detectType(Buffer.from("<!-- t=00:00:01 -->\nThe lantern is lit.\n")), "markdown");
  assert.equal(detectType(Buffer.from("<!-- never closed\n<html></html>\n")), "markdown");
  assert.equal(detectType(Buffer.from("<html-preview></html-preview>\n")), "markdown");
  assert.equal(detectType(Buffer.from(`${"<!-- c -->\n".repeat(200)}# Lamps\n`)), "markdown");
});

test("checkName refuses a name that lies, with the extension and the content in the sentence", () => {
  const cases: [string, Buffer, string][] = [
    ["book.pdf", EPUB, 'this file is named ".pdf", and its content is an EPUB'],
    ["book.epub", Buffer.from("# Lamps\n"), 'this file is named ".epub", and its content is a Markdown text'],
    ["notes.md", PDF, 'this file is named ".md", and its content is a PDF'],
    ["Page.HTM", EPUB, 'this file is named ".HTM", and its content is an EPUB'],
    ["page.xhtml", PDF, 'this file is named ".xhtml", and its content is a PDF'],
    ["book.docx", Buffer.from("lamp\0oil"), 'this file is named ".docx", and its content is not a Word document'],
    ["book.pdf", Buffer.from("lamp\0oil"), 'this file is named ".pdf", and its content is not a PDF'],
  ];
  for (const [name, data, sentence] of cases) {
    assert.throws(() => checkName(name, detectType(data)), refused(sentence), name);
  }
});

test("checkName lets the content decide inside the text types and for a name that says nothing", () => {
  const passing: [string, Buffer][] = [
    ["talk.md", Buffer.from(SRT)],
    ["talk.vtt", Buffer.from("# Lamps\n")],
    ["Harbour Log.txt", Buffer.from("# Lamps\n")],
    ["page.dat", Buffer.from("<!doctype html>\n<html></html>\n")],
    ["Harbour Log", EPUB],
    ["book.EPUB", EPUB],
    ["notes.txt", Buffer.from("lamp\0oil")],
    ["notes.md", Buffer.from("lamp\0oil")],
  ];
  for (const [name, data] of passing) assert.doesNotThrow(() => checkName(name, detectType(data)), name);
});

test("checkFileSize refuses a size over the limit and an empty file", () => {
  assert.throws(() => checkFileSize(620 * MB), refused("this file has 620 MB, and the limit is 500 MB"));
  assert.throws(() => checkFileSize(500 * MB + 1), refused("this file has 501 MB, and the limit is 500 MB"));
  assert.throws(() => checkFileSize(0), refused("this file is empty"));
  assert.throws(() => checkFileSize(3 * MB, limits({ maxFileBytes: 2 * MB })), refused("this file has 3 MB, and the limit is 2 MB"));
  assert.doesNotThrow(() => checkFileSize(500 * MB));
  assert.doesNotThrow(() => checkFileSize(1));
});

test("an archive that unpacks past the limit is refused before all of it is unpacked", async () => {
  const data = makeZip([{ name: "a.txt", data: Buffer.alloc(5 * MB), method: 8, declaredSize: 100 }]);
  let seen = 0;
  await assert.rejects(
    checkArchive(data, limits({ maxUnpackedBytes: MB }), (bytes) => (seen += bytes)),
    refused("this archive unpacks to more than 1 MB"),
  );
  assert.ok(seen > MB && seen < 2 * MB, `the counter saw ${seen} bytes`);
  await assert.rejects(checkArchive(makeZip([{ name: "a.txt", data: Buffer.alloc(2 * MB) }]), limits({ maxUnpackedBytes: MB })), refused("this archive unpacks to more than 1 MB"));
});

test("the unpacked limit counts all entries together", async () => {
  const data = makeZip(["a", "b", "c"].map((name) => ({ name, data: Buffer.alloc(400 * 1024), method: 8 })));
  await assert.rejects(checkArchive(data, limits({ maxUnpackedBytes: MB })), refused("this archive unpacks to more than 1 MB"));
});

test("an archive that declares a wrong size for an entry is refused", async () => {
  const sentence = "this archive declares a wrong size for a file in it";
  const short = makeZip([{ name: "a.txt", data: "x".repeat(2000), method: 8, declaredSize: 100 }]);
  await assert.rejects(checkArchive(short), refused(sentence));
  const long = makeZip([{ name: "a.txt", data: "x".repeat(100), declaredSize: 2000 }]);
  await assert.rejects(checkArchive(long), refused(sentence));
});

test("an archive packed too tightly is refused for its ratio", async () => {
  const data = makeZip([{ name: "zeros.bin", data: Buffer.alloc(MB), method: 8 }]);
  const times = Math.ceil(MB / data.length).toLocaleString("en-US");
  await assert.rejects(
    checkArchive(data),
    refused(`this archive is packed ${times} times smaller than its content, and the limit is 200`),
  );
  assert.deepEqual(await checkArchive(data, limits({ maxRatio: 100_000 })), { entries: 1, unpackedBytes: MB });
});

test("an archive with more entries than the limit is refused", async () => {
  const eleven = makeZip(Array.from({ length: 11 }, (_, i) => ({ name: `part-${i}.txt`, data: "lamp" })));
  await assert.rejects(checkArchive(eleven, limits({ maxEntries: 10 })), refused("this archive holds 11 files, and the limit is 10"));
  assert.deepEqual(await checkArchive(eleven, limits({ maxEntries: 11 })), { entries: 11, unpackedBytes: 44 });
  const many = makeZip(Array.from({ length: 5210 }, (_, i) => ({ name: `${i}`, data: "" })));
  await assert.rejects(checkArchive(many), refused("this archive holds 5,210 files, and the limit is 5,000"));
});

test("an entry that leaves the archive, links, has a password or an unknown packing is refused", async () => {
  const path = "this archive holds a file whose path leaves the archive";
  const cases: [string, ZipEntrySpec, string][] = [
    ["a parent folder", { name: "../outside.txt", data: "x" }, path],
    ["a parent folder further down", { name: "a\\..\\..\\outside.txt", data: "x" }, path],
    ["a root path", { name: "/etc/outside.txt", data: "x" }, path],
    ["a root path with a backslash", { name: "\\outside.txt", data: "x" }, path],
    ["a drive letter", { name: "C:\\outside.txt", data: "x" }, path],
    ["a symbolic link", { name: "link", data: "target", mode: 0o120777 }, "this archive holds a link to another file"],
    ["a password", { name: "secret.txt", data: "x", encrypted: true }, "this archive holds a file with a password"],
    ["method 12", { name: "a.txt", data: "x", method: 12 }, "this archive holds a file packed in a way that cannot be read"],
  ];
  for (const [label, entry, sentence] of cases) {
    await assert.rejects(checkArchive(makeZip([MIMETYPE, entry])), refused(sentence), label);
  }
  // Two dots inside a name are not a parent folder.
  await checkArchive(makeZip([MIMETYPE, { name: "notes..txt", data: "x" }, { name: "text/", data: "" }]));
});

test("a path that leaves the archive is found in the name in front of the data too", async () => {
  const data = makeZip([{ name: "in-folder.text", data: "x" }]);
  data.write("../outside.txt", 30, "latin1");
  await assert.rejects(checkArchive(data), refused("this archive holds a file whose path leaves the archive"));
});

test("a cut off or broken archive is refused as damaged", async () => {
  const damaged = refused("this archive is damaged");
  await assert.rejects(checkArchive(EPUB.subarray(0, EPUB.length >> 1)), damaged);
  await assert.rejects(checkArchive(EPUB.subarray(0, EPUB.length - 10)), damaged);
  await assert.rejects(checkArchive(Buffer.from("PK\x03\x04", "latin1")), damaged);
  // A broken deflate stream inside a directory that reads well.
  const broken = makeZip([{ name: "a.txt", data: "lamp oil ".repeat(100), method: 8 }]);
  broken.fill(0xff, 35, 40);
  await assert.rejects(checkArchive(broken), damaged);
});

test("an end record that counts fewer entries than the directory holds is refused", async () => {
  const data = makeZip([MIMETYPE, { name: "../hidden.txt", data: "x" }]);
  data.writeUInt16LE(1, data.length - 22 + 8);
  data.writeUInt16LE(1, data.length - 22 + 10);
  await assert.rejects(checkArchive(data), refused("this archive is damaged"));
});

test("an honest archive passes, with the number of its entries and their real size", async () => {
  assert.deepEqual(await checkArchive(EPUB), { entries: 2, unpackedBytes: 20 + 29 });
});

// A job as a drop makes it: the file lies outside every folder that the pipeline knows.
function dropped(name: string, data: Buffer) {
  const folder = join(library.dir, "dropped");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), data);
  return createJob(db, {
    source: {
      slug: "harbour-drop",
      shelfId: "product",
      title: "Harbour Log",
      shortTitle: "Harbour",
      kind: "notes",
      localOnly: true,
      licenceNote: null,
    },
    shelf: null,
    originName: name,
    inputPath: join(folder, name),
  });
}

async function runDropped(name: string, data: Buffer) {
  const job = dropped(name, data);
  const run = await runJobProcess(library.dir, job.id);
  return { id: job.id, run };
}

// The first stage alone, so that no converter has to read the file.
async function detect(name: string, data: Buffer) {
  const job = dropped(name, data);
  const dir = jobDir(job.id);
  mkdirSync(dir, { recursive: true });
  const signal = new AbortController().signal;
  await detectStage.run({ job, slug: job.slug, input: job.inputPath, settings: {}, dir, report: () => {}, signal });
  return readDetected(dir)!;
}

test("the detect stage keeps the size of an archive, and copies each type under its own ending", async () => {
  const word = await detect("lamps.docx", makeZip(WORD));
  assert.deepEqual([word.type, word.ext, word.archive], ["docx", "docx", { entries: 2, unpackedBytes: 8 + 11 }]);
  assert.deepEqual((await detect("lamps.epub", EPUB)).archive, { entries: 2, unpackedBytes: 20 + 29 });
  const talk = await detect("talk.vtt", Buffer.from("WEBVTT\n"));
  assert.deepEqual([talk.type, talk.ext, "archive" in talk], ["vtt", "vtt", false]);
});

test("the detect stage asks for the size of a file before it reads any byte of it", async (t) => {
  const limit = INTAKE_LIMITS.maxFileBytes;
  t.after(() => (INTAKE_LIMITS.maxFileBytes = limit));
  INTAKE_LIMITS.maxFileBytes = 0;
  // A folder has a size and no bytes to read, so only a stage that reads first fails in another way.
  const job = dropped("lamps.md", Buffer.from("# Lamps\n"));
  const signal = new AbortController().signal;
  await assert.rejects(
    detectStage.run({ job, slug: job.slug, input: library.dir, settings: {}, dir: library.dir, report: () => {}, signal }),
    IntakeRefused,
  );
});

test("a job that drops a zip with a path that leaves it fails with the plain sentence and keeps no copy", async () => {
  const sentence = "this archive holds a file whose path leaves the archive";
  const { id, run } = await runDropped("book.epub", makeZip([MIMETYPE, { name: "../outside.txt", data: "x" }]));
  assert.deepEqual(run.result, { state: "failed", error: sentence }, run.stderr);
  assert.equal(getJob(db, id)!.error, sentence);
  assert.deepEqual(readdirSync(jobDir(id)).filter((name) => name.startsWith("original.")), []);
});

test("a job refuses an empty file and a name that lies, each with its sentence", async () => {
  for (const [name, data, sentence] of [
    ["empty.md", Buffer.alloc(0), "this file is empty"],
    ["book.pdf", EPUB, 'this file is named ".pdf", and its content is an EPUB'],
  ] as const) {
    const { id, run } = await runDropped(name, data);
    assert.deepEqual(run.result, { state: "failed", error: sentence }, run.stderr);
    assert.deepEqual(readdirSync(jobDir(id)), []);
  }
});
