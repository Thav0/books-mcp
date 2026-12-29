// The SRT, WebVTT and plain text converters, and what every converter of the folder promises.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { docxConverter } from "../src/convert/docx.ts";
import { htmlConverter } from "../src/convert/html.ts";
import { structureOf } from "../src/convert/structure.ts";
import { srtConverter, vttConverter, vttToSrt } from "../src/convert/subtitles.ts";
import { markdownConverter } from "../src/convert/text.ts";
import type { ConvertInput, Converter } from "../src/convert/types.ts";
import { makeDocx } from "./fixtures/docx.ts";
import { makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
after(() => library.remove());

function input(name: string, content: string | Buffer, dir = library.dir): ConvertInput {
  const file = join(dir, name);
  writeFileSync(file, content);
  return { file, type: "srt", title: "Harbour talk", workDir: dir, signal: new AbortController().signal, report: () => {} };
}

const BOM = "\uFEFF";
const CONVERTERS = [markdownConverter, srtConverter, vttConverter, docxConverter, htmlConverter];

test("a VTT text and an SRT text with the same cues give the same Markdown", async () => {
  const cues = [
    ["00:00:01", "00:00:03", "Good morning, <i>keeper</i>."],
    ["00:00:03", "00:00:05", "The tide is\nrising."],
    ["00:01:02", "00:01:04", "After a pause comes a new paragraph."],
    ["01:00:00", "01:00:02", "An hour later."],
  ];
  const srt = cues.map(([start, end, text], i) => `${i + 1}\n${start},250 --> ${end},750\n${text}\n`).join("\n");
  const vtt = `WEBVTT\n\n${cues.map(([start, end, text]) => `${start}.250 --> ${end}.750\n${text}\n`).join("\n")}`;
  const fromSrt = await srtConverter.convert(input("talk.srt", `${BOM}${srt}`));
  const fromVtt = await vttConverter.convert(input("talk.vtt", `${BOM}${vtt.replaceAll("\n", "\r\n")}`));
  assert.equal(fromVtt, fromSrt);
  assert.equal(
    fromVtt,
    "# Harbour talk\n\n<!-- t=00:00:01 -->\nGood morning, keeper. The tide is rising.\n\n" +
      "<!-- t=00:01:02 -->\nAfter a pause comes a new paragraph.\n\n<!-- t=01:00:00 -->\nAn hour later.\n",
  );
});

// One cue of two seconds, as the SRT text that has to come out.
const cue = (words: string, n = 1): string => `${n}\n00:00:01,000 --> 00:00:03,000\n${words}\n`;
const TIMES = "00:00:01.000 --> 00:00:03.000";

test("WebVTT: the header line and what follows it are no cue", () => {
  assert.equal(vttToSrt(`WEBVTT - Harbour talk\nKind: captions\n\n${TIMES}\nhello\n`), cue("hello"));
});

test("WebVTT: NOTE, STYLE and REGION blocks are dropped", () => {
  for (const block of ["NOTE", "NOTE an old cue", "STYLE", "REGION"]) {
    const text = `WEBVTT\n\n${block}\n00:00:09.000 --> 00:00:10.000\nhidden\n\n${TIMES}\nhello\n`;
    assert.equal(vttToSrt(text), cue("hello"), block);
  }
});

test("WebVTT: the name of a cue is not part of its words", () => {
  assert.equal(vttToSrt(`WEBVTT\n\nintro-7\n${TIMES}\nhello\n`), cue("hello"));
});

test("WebVTT: a time with no hours gets them", () => {
  const text = "WEBVTT\n\n01:02.500 --> 01:04.000\nhello\n";
  assert.equal(vttToSrt(text), "1\n00:01:02,500 --> 00:01:04,000\nhello\n");
});

test("WebVTT: the settings after the end time are dropped", () => {
  assert.equal(vttToSrt(`WEBVTT\n\n${TIMES} line:0 position:50%\nhello\n`), cue("hello"));
});

test("WebVTT: tags are removed and their words stay", () => {
  const words = "<v Ana>Tie <c.loud>the</c> <i>knot</i></v> <00:01:02.000>now";
  assert.equal(vttToSrt(`WEBVTT\n\n${TIMES}\n${words}\n`), cue("Tie the knot now"));
});

test("WebVTT: the entities are read, once", () => {
  const words = "salt &amp; tar &lt;pitch&gt; on&nbsp;deck, written &amp;lt;";
  assert.equal(vttToSrt(`WEBVTT\n\n${TIMES}\n${words}\n`), cue("salt & tar <pitch> on deck, written &lt;"));
});

test("WebVTT: a '<' that a cue spells out reaches the Markdown", async () => {
  const markdown = await vttConverter.convert(input("tag.vtt", `WEBVTT\n\n${TIMES}\n<i>Use</i> a &lt;div&gt; here.\n`));
  assert.equal(markdown, "# Harbour talk\n\n<!-- t=00:00:01 -->\nUse a <div> here.\n");
});

test("WebVTT: a line with one space does not end a cue, and a cue with no words is left out", () => {
  const text = `WEBVTT\n\n${TIMES}\n \nhello\n\n${TIMES}\n<c></c>\n\n${TIMES}\nbye\n`;
  assert.equal(vttToSrt(text), `${cue("hello")}\n${cue("bye", 2)}`);
});

test("a Markdown file with a byte order mark and CRLF line ends comes back clean", async () => {
  const text = `${BOM}# Harbour log\r\n\r\n\r\n\r\nRopes are dry.  \r\n## Lamps\r\nAll lit.\r\n\r\n\r\n`;
  const markdown = await markdownConverter.convert(input("log.md", text));
  assert.equal(markdown, "# Harbour log\n\nRopes are dry.  \n## Lamps\nAll lit.\n");
  assert.deepEqual(structureOf(markdown).headings, { "1": 1, "2": 1 });
});

test("every converter says who it is, needs no program and is always there", async () => {
  const known = CONVERTERS.map(({ id, label, types, external }) => ({ id, label, types, external }));
  assert.deepEqual(known, [
    { id: "markdown", label: "Markdown or plain text", types: ["markdown"], external: false },
    { id: "srt", label: "SRT subtitles", types: ["srt"], external: false },
    { id: "vtt", label: "WebVTT subtitles", types: ["vtt"], external: false },
    { id: "docx", label: "Word document, built in", types: ["docx"], external: false },
    { id: "html", label: "Web page, the main article", types: ["html"], external: false },
  ]);
  for (const converter of CONVERTERS) assert.deepEqual(await converter.available(), { ok: true, version: null });
});

test("every converter ends with one line break and writes nothing to disk", async () => {
  const word = "A rope.";
  const files: [Converter, string, string | Buffer][] = [
    [markdownConverter, "a.md", `${word}\n\n\n\n\n`],
    // With no cue, the SRT step writes three line breaks after the title.
    [srtConverter, "a.srt", ""],
    [vttConverter, "a.vtt", "WEBVTT\n"],
    [docxConverter, "a.docx", makeDocx([{ kind: "paragraph", text: word }])],
    [htmlConverter, "a.html", `<html><body><article><h1>A rope</h1><p>${word.repeat(20)}</p></article></body></html>`],
  ];
  for (const [converter, name, content] of files) {
    const dir = join(library.dir, converter.id);
    mkdirSync(dir);
    const markdown = await converter.convert(input(name, content, dir));
    assert.match(markdown, /[^\n]\n$/, converter.id);
    assert.ok(!markdown.includes("\n\n\n"), converter.id);
    assert.deepEqual(readdirSync(dir), [name], converter.id);
  }
});

test("every converter stops with the signal's reason when the signal is already aborted", async () => {
  const reason = new Error("the job was cancelled");
  // The file does not exist, so a converter that starts its work first fails with another error.
  const file = join(library.dir, "missing");
  for (const converter of CONVERTERS) {
    const stopped = { file, type: converter.types[0]!, title: "Harbour talk", workDir: library.dir, report: () => {} };
    await assert.rejects(
      converter.convert({ ...stopped, signal: AbortSignal.abort(reason) }),
      (error) => error === reason,
      converter.id,
    );
  }
});
