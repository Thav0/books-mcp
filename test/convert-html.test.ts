// The web page converter: the article stays, what stands around it goes, and nothing asks the network.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { htmlConverter } from "../src/convert/html.ts";
import { structureOf } from "../src/convert/structure.ts";
import { type ConvertInput, ConverterFailed } from "../src/convert/types.ts";
import { makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
after(() => library.remove());

function input(name: string, html: string): ConvertInput {
  const file = join(library.dir, name);
  writeFileSync(file, html);
  return { file, type: "html", title: "Given title", workDir: library.dir, signal: new AbortController().signal, report: () => {} };
}

const SENTENCE = "The keeper writes down the height of the water every morning, and compares it with the table. ";
const TEXT = `<p>${SENTENCE.repeat(3)}</p>`;

// A page with the things that stand around an article. Each holds a word that must not come through.
const page = (main: string, title = "<title>Harbour notes</title>"): string =>
  `<!doctype html><html><head>${title}<style>.STYLEWORD { color: red }</style>` +
  `<link rel="stylesheet" href="https://cdn.invalid/page.css"><script src="https://cdn.invalid/page.js"></script></head>` +
  `<body><header><p>HEADERWORD</p><a href="/">Home</a></header>` +
  `<nav><ul><li><a href="/a">NAVWORD one</a></li><li><a href="/b">NAVWORD two</a></li></ul></nav>${main}` +
  `<aside class="sidebar"><a href="/c">SIDEWORD</a></aside><footer>FOOTERWORD</footer>` +
  `<script>var SCRIPTWORD = 1;</script></body></html>`;

const convert = (name: string, html: string): Promise<string> => htmlConverter.convert(input(name, html));

test("the article's headings and text come through, and nothing that stands around it", async () => {
  const markdown = await convert(
    "article.html",
    page(`<article><h1>Reading the tide</h1>${TEXT}<h2>The gauge</h2>${TEXT}</article>`),
  );
  assert.deepEqual(structureOf(markdown).headings, { "1": 1, "2": 1 });
  assert.ok(markdown.startsWith("# Reading the tide\n\nThe keeper writes down"));
  assert.ok(markdown.includes("\n\n## The gauge\n\n"));
  assert.doesNotMatch(markdown, /HEADERWORD|NAVWORD|SIDEWORD|FOOTERWORD|SCRIPTWORD|STYLEWORD/);
  assert.ok(markdown.endsWith("table.\n") && !markdown.includes("\n\n\n"));
});

test("an h1 stays at level 1 when it repeats the page title or holds a link", async () => {
  for (const heading of ["Harbour notes", `<a href="#top">Harbour <em>notes</em></a>`]) {
    const markdown = await convert("h1.html", page(`<article><h1>${heading}</h1>${TEXT}<h2>The gauge</h2>${TEXT}</article>`));
    assert.ok(markdown.startsWith("# Harbour notes\n\nThe keeper"), `${heading}: ${markdown.slice(0, 40)}`);
    assert.deepEqual(structureOf(markdown).headings, { "1": 1, "2": 1 });
    assert.ok(!markdown.includes("\uE000"));
  }
});

test("an article with no h1 starts with '# ' and the title of the page", async () => {
  const markdown = await convert("no-h1.html", page(`<article><h2>The gauge</h2>${TEXT}</article>`));
  assert.ok(markdown.startsWith("# Harbour notes\n\n## The gauge\n\n"), markdown.slice(0, 60));
});

test("a page with no title and no h1 starts with the title of the source", async () => {
  const markdown = await convert("no-title.html", page(`<article>${TEXT}</article>`, ""));
  assert.ok(markdown.startsWith("# Given title\n\nThe keeper"), markdown.slice(0, 60));
});

test("a picture leaves no line, even one that carries its whole file as text", async () => {
  const data = `data:image/png;base64,${"ABCD".repeat(3000)}`;
  const pictures = `<p><img alt="pier" width="800" height="600" src="${data}"></p><p><img src="pier.png" width="800" height="600"></p>`;
  const markdown = await convert("picture.html", page(`<article><h2>The pier</h2>${TEXT}${pictures}${TEXT}</article>`));
  assert.doesNotMatch(markdown, /data:|!\[|pier\.png/);
});

test("a link that was relative on the page keeps its words and loses its address", async () => {
  const links =
    `<p>See the <a href="/tables/tide.html">tide table</a>, the <a href="#gauge">gauge</a> ` +
    `and the <a href="https://harbour.example/log">harbour log</a>.</p>`;
  const markdown = await convert("links.html", page(`<article><h1>Reading the tide</h1>${TEXT}${links}${TEXT}</article>`));
  assert.ok(
    // A link inside the page stays as it is, and so does one with a full address.
    markdown.includes("See the tide table, the [gauge](#gauge) and the [harbour log](https://harbour.example/log)."),
    markdown.slice(0, 600),
  );
  assert.doesNotMatch(markdown, /page\.invalid/);
});

test("the converter makes no network request", async () => {
  const real = globalThis.fetch;
  const calls: unknown[] = [];
  globalThis.fetch = async (address) => {
    calls.push(address);
    return new Response("");
  };
  try {
    const remote = `<img src="https://cdn.invalid/pier.png" width="800" height="600"><iframe src="https://cdn.invalid/film"></iframe>`;
    await convert("remote.html", page(`<article><h1>Reading the tide</h1>${TEXT}${remote}${TEXT}</article>`));
    await assert.rejects(convert("remote-empty.html", page("")));
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = real;
  }
});

test("a page with no article text fails with a plain sentence", async () => {
  await assert.rejects(
    convert("empty.html", page("")),
    (error) => error instanceof ConverterFailed && error.message === "this page has no article text",
  );
});
