// The outside programs, with test/helpers/fake-tool.ts in the place of the ones that may not be installed.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import AdmZip from "adm-zip";
import { detectTool, externalTools, markerConverter, pandocConverter, toolCommand, type ToolName } from "../src/convert/external.ts";
import { ConverterFailed, type ConvertInput, type ConvertProgress } from "../src/convert/types.ts";
import { epubToMarkdown } from "../src/ingest/epub-to-md.ts";
import { makeTempLibrary } from "./fixtures/library.ts";

const FAKE = join(import.meta.dirname, "helpers", "fake-tool.ts");
const fake = (...args: string[]) => [process.execPath, FAKE, ...args];
const variableOf = (name: ToolName) => `BOOKS_MCP_TOOL_${name.toUpperCase()}`;

// Sets a variable of the environment until the test ends.
function setVariable(t: TestContext, name: string, value: string | undefined) {
  const before = process.env[name];
  const put = (next: string | undefined) => (next === undefined ? delete process.env[name] : (process.env[name] = next));
  put(value);
  t.after(() => put(before));
}

const useTool = (t: TestContext, name: ToolName, command: string[]) => setVariable(t, variableOf(name), JSON.stringify(command));

async function job(t: TestContext, name = "book.pdf") {
  const folder = await makeTempLibrary();
  t.after(() => folder.remove());
  const file = join(folder.dir, name);
  writeFileSync(file, "an invented file");
  const controller = new AbortController();
  const reports: ConvertProgress[] = [];
  const input: ConvertInput = {
    file,
    type: "pdf",
    title: "Tide Tables",
    workDir: join(folder.dir, "work"),
    signal: controller.signal,
    report: (progress) => reports.push(progress),
  };
  return { dir: folder.dir, input, reports, controller };
}

const isRunning = (id: number) => {
  try {
    process.kill(id, 0);
    return true;
  } catch {
    return false;
  }
};

// Waits for the sleeping program to say who it is, and ends it in any case when the test is over.
async function sleeperId(t: TestContext, file: string): Promise<number> {
  for (let tries = 0; tries < 600 && !existsSync(file); tries++) await sleep(50);
  const id = Number(readFileSync(file, "utf8"));
  t.after(() => {
    if (isRunning(id)) process.kill(id, "SIGKILL");
  });
  return id;
}

async function assertGoneWithin5Seconds(id: number) {
  for (let tries = 0; tries < 100 && isRunning(id); tries++) await sleep(50);
  assert.throws(() => process.kill(id, 0), "the program is still running");
}

const failure = (message: string | RegExp, lastLines: string[] = []) => (error: unknown) => {
  assert.ok(error instanceof ConverterFailed, String(error));
  if (typeof message === "string") assert.equal(error.message, message);
  else assert.match(error.message, message);
  assert.deepEqual(error.lastLines, lastLines);
  return true;
};

test("toolCommand gives the usual program names", (t) => {
  for (const name of ["marker", "pandoc", "whisper"] as const) setVariable(t, variableOf(name), undefined);
  assert.deepEqual(toolCommand("marker"), ["marker_single"]);
  assert.deepEqual(toolCommand("pandoc"), ["pandoc"]);
  assert.deepEqual(toolCommand("whisper"), ["whisper-cli"]);
});

test("toolCommand reads the variable and ignores a value that is not a JSON list of strings", (t) => {
  setVariable(t, variableOf("marker"), '["python", "marker.py"]');
  assert.deepEqual(toolCommand("marker"), ["python", "marker.py"]);
  for (const value of ["marker_two", '"marker_two"', '{"0":"a"}', "[1, 2]", '["a", null]', "[]"]) {
    process.env[variableOf("marker")] = value;
    assert.deepEqual(toolCommand("marker"), ["marker_single"], value);
  }
});

test("detectTool reads a version from the program", async (t) => {
  useTool(t, "marker", fake("version"));
  assert.deepEqual(await detectTool("marker"), { ok: true, version: "4.5.6" });
  assert.deepEqual(await markerConverter.available(), { ok: true, version: "4.5.6" });
});

test("detectTool counts a program that runs and fails as installed", async (t) => {
  useTool(t, "marker", fake("fail", "stdout"));
  assert.deepEqual(await detectTool("marker"), { ok: true, version: null });
});

test("detectTool answers not installed for a program that does not exist", async (t) => {
  const { dir } = await job(t);
  useTool(t, "marker", [join(dir, "no-such-program")]);
  useTool(t, "pandoc", [join(dir, "no-such-program")]);
  assert.deepEqual(await detectTool("marker"), { ok: false, reason: "Marker is not installed" });
  assert.deepEqual(await pandocConverter.available(), { ok: false, reason: "Pandoc is not installed" });
});

test("detectTool gives a program that hangs 10 seconds, ends it, and says that it did not answer", async (t) => {
  const { dir } = await job(t);
  const idFile = join(dir, "id");
  useTool(t, "whisper", fake("sleep", idFile));
  const started = Date.now();
  const answer = detectTool("whisper");
  const id = await sleeperId(t, idFile);
  assert.deepEqual(await answer, { ok: false, reason: "Whisper did not answer" });
  assert.ok(Date.now() - started < 40_000);
  await assertGoneWithin5Seconds(id);
});

test("detectTool asks a program once and keeps its answer, and asks again when the command is another one", async (t) => {
  const { dir } = await job(t);
  const first = join(dir, "first");
  const second = join(dir, "second");
  const asked = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).length;

  useTool(t, "pandoc", fake("count", first));
  assert.deepEqual(await detectTool("pandoc"), { ok: true, version: "7.8.9" });
  // Two at the same moment share one answer too.
  await Promise.all([detectTool("pandoc"), pandocConverter.available(), externalTools()]);
  assert.equal(asked(first), 1);

  // Set directly, because the hook of the first setting already puts the variable back.
  process.env[variableOf("pandoc")] = JSON.stringify(fake("count", second));
  assert.deepEqual(await detectTool("pandoc"), { ok: true, version: "7.8.9" });
  assert.equal(asked(second), 1);
  assert.equal(asked(first), 1);
});

test("externalTools lists the three programs", async (t) => {
  const { dir } = await job(t);
  useTool(t, "marker", fake("version"));
  useTool(t, "pandoc", [join(dir, "no-such-program")]);
  useTool(t, "whisper", fake("version"));
  assert.deepEqual(await externalTools(), [
    { id: "marker", label: "Marker", availability: { ok: true, version: "4.5.6" } },
    { id: "pandoc", label: "Pandoc", availability: { ok: false, reason: "Pandoc is not installed" } },
    { id: "whisper", label: "Whisper", availability: { ok: true, version: "4.5.6" } },
  ]);
});

test("the converters of outside programs say who they are", () => {
  const facts = [pandocConverter, markerConverter].map(({ id, label, types, external }) => ({ id, label, types, external }));
  assert.deepEqual(facts, [
    { id: "pandoc", label: "EPUB through pandoc", types: ["epub"], external: true },
    { id: "marker", label: "PDF through Marker", types: ["pdf"], external: true },
  ]);
});

test("a good run of Marker returns its Markdown and leaves no folder behind", async (t) => {
  const { input, reports } = await job(t);
  useTool(t, "marker", fake("write"));
  const markdown = await markerConverter.convert(input);
  const [heading, blank, args, end] = markdown.split("\n");
  assert.deepEqual([heading, blank, end], ["# Tide Tables", "", ""]);
  const [file, outputFlag, output, formatFlag, format] = JSON.parse(args!) as string[];
  assert.deepEqual([file, outputFlag, formatFlag, format], [input.file, "--output_dir", "--output_format", "markdown"]);
  assert.ok(output!.startsWith(join(input.workDir, "marker-")), output);
  assert.deepEqual(readdirSync(input.workDir), []);
  assert.deepEqual(reports, [{ done: 0, total: null, unit: "pages", message: "Marker does not report progress" }]);
});

test("a run that exits with 3 fails with the exit code and the last 20 lines", async (t) => {
  const last = Array.from({ length: 20 }, (_, i) => `line ${i + 11}`);
  for (const stream of ["stderr", "stdout"]) {
    const { input } = await job(t);
    process.env[variableOf("marker")] = JSON.stringify(fake("fail", stream));
    await assert.rejects(markerConverter.convert(input), failure("Marker stopped with an error (exit code 3)", last), stream);
    assert.deepEqual(readdirSync(input.workDir), []);
  }
  delete process.env[variableOf("marker")];
});

test("a Marker that does not exist fails with a plain sentence", async (t) => {
  const { dir, input } = await job(t);
  useTool(t, "marker", [join(dir, "no-such-program")]);
  await assert.rejects(markerConverter.convert(input), failure("Marker is not installed"));
  assert.deepEqual(readdirSync(input.workDir), []);
});

test("a Marker that cannot be started says so", async (t) => {
  const { dir, input } = await job(t);
  const notAProgram = join(dir, "not-a-program.exe");
  writeFileSync(notAProgram, "only words", { mode: 0o644 });
  useTool(t, "marker", [notAProgram]);
  await assert.rejects(markerConverter.convert(input), failure(/^Marker cannot be started \([A-Z]+\)$/));
  assert.deepEqual(readdirSync(input.workDir), []);
});

test("a Marker that is killed, or writes nothing, fails", async (t) => {
  const { input } = await job(t);
  useTool(t, "marker", fake("die"));
  await assert.rejects(markerConverter.convert(input), failure(/^Marker stopped with an error \((signal SIGKILL|exit code \d+)\)$/));
  process.env[variableOf("marker")] = JSON.stringify(fake("version"));
  await assert.rejects(
    markerConverter.convert(input),
    failure("Marker wrote no Markdown", ["not asked for a version"]),
  );
});

test("a cancel ends the program of Marker and leaves no folder behind", async (t) => {
  const { dir, input, controller } = await job(t);
  const idFile = join(dir, "id");
  useTool(t, "marker", fake("sleep", idFile));
  const ended = assert.rejects(markerConverter.convert(input), { name: "AbortError" });
  const id = await sleeperId(t, idFile);
  assert.ok(isRunning(id));
  const cancelled = Date.now();
  controller.abort();
  await ended;
  assert.ok(Date.now() - cancelled < 5000, "the conversion went on after the cancel");
  await assertGoneWithin5Seconds(id);
  assert.deepEqual(readdirSync(input.workDir), []);
});

// On Windows a program such as Marker is a launcher that starts the program that does the work. The other
// systems end only the program that was started, and there Control+C in a terminal reaches the rest.
test("a cancel ends the program, and on Windows what the program started too", async (t) => {
  const { dir, input, controller } = await job(t);
  const idFile = join(dir, "id");
  useTool(t, "marker", fake("family", idFile));
  const ended = assert.rejects(markerConverter.convert(input), { name: "AbortError" });
  const id = await sleeperId(t, idFile);
  const startedByIt = await sleeperId(t, `${idFile}.child`);
  assert.ok(isRunning(id) && isRunning(startedByIt));
  controller.abort();
  await ended;
  await assertGoneWithin5Seconds(id);
  if (process.platform === "win32") await assertGoneWithin5Seconds(startedByIt);
});

test("a job that is already cancelled starts no program", async (t) => {
  // An EPUB that works, so only the cancel stops the work before anything is written.
  const { input, reports } = await job(t, "book.epub");
  writeEpub(input.file);
  useTool(t, "marker", fake("write"));
  await assert.rejects(markerConverter.convert({ ...input, signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(pandocConverter.convert({ ...input, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(reports, []);
  assert.ok(!existsSync(input.workDir));
});

test("a cancel while pandoc works is a cancel, not a failure, and leaves no file behind", async (t) => {
  const { input, controller } = await job(t, "book.epub");
  writeEpub(input.file);
  const ended = assert.rejects(pandocConverter.convert({ ...input, type: "epub" }), { name: "AbortError" });
  controller.abort();
  await ended;
  assert.deepEqual(readdirSync(input.workDir), []);
});

// The smallest EPUB that pandoc reads.
function writeEpub(file: string): void {
  const zip = new AdmZip();
  const add = (name: string, text: string) => zip.addFile(name, Buffer.from(text, "utf8"));
  add("mimetype", "application/epub+zip");
  add(
    "META-INF/container.xml",
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
      '<rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  );
  add(
    "content.opf",
    '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">' +
      '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Tide Tables</dc:title>' +
      '<dc:identifier id="id">tide</dc:identifier><dc:language>en</dc:language></metadata>' +
      '<manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest>' +
      '<spine><itemref idref="c"/></spine></package>',
  );
  add(
    "chapter.xhtml",
    '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Tide Tables</h1><p>The keeper writes in pencil.</p></body></html>',
  );
  zip.writeZip(file);
}

const pandocHere = (await detectTool("pandoc")).ok;

test("pandoc gives what the EPUB stage gives and leaves no file behind", { skip: !pandocHere }, async (t) => {
  const { dir, input } = await job(t, "book.epub");
  writeEpub(input.file);
  const markdown = await pandocConverter.convert({ ...input, type: "epub" });
  assert.match(markdown, /^# Tide Tables$/m);
  assert.equal(markdown, await epubToMarkdown(input.file, join(dir, "other")));
  assert.deepEqual(readdirSync(input.workDir), []);
});

test("the pandoc conversion starts the program that the variable names", async (t) => {
  const { input } = await job(t, "book.epub");
  writeEpub(input.file);
  useTool(t, "pandoc", fake("fail", "stderr"));
  const last20 = Array.from({ length: 20 }, (_, index) => `line ${index + 11}`);
  await assert.rejects(pandocConverter.convert({ ...input, type: "epub" }), failure("pandoc could not read this EPUB", last20));
  assert.deepEqual(readdirSync(input.workDir), []);
});

test("pandoc that is not there fails with a plain sentence and leaves no file behind", async (t) => {
  const { dir, input } = await job(t, "book.epub");
  writeEpub(input.file);
  setVariable(t, "PATH", join(dir, "nothing-here"));
  await assert.rejects(pandocConverter.convert({ ...input, type: "epub" }), failure("Pandoc is not installed"));
  assert.deepEqual(readdirSync(input.workDir), []);
});

test("an EPUB that cannot be opened fails with a plain sentence that holds no path", async (t) => {
  const { input } = await job(t, "book.epub");
  await assert.rejects(pandocConverter.convert({ ...input, type: "epub" }), failure("pandoc could not read this EPUB"));
});
