// The built-in EPUB converter: the headings it keeps, the pages it drops and the files it refuses.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import AdmZip from "adm-zip";
import { epubConverter } from "../src/convert/epub.ts";
import { structureOf } from "../src/convert/structure.ts";
import { ConverterFailed, type ConvertInput, type ConvertProgress } from "../src/convert/types.ts";
import { COVER, makeEpub, PAGES, type EpubOptions } from "./fixtures/epub.ts";
import { makeTempLibrary } from "./fixtures/library.ts";

const library = await makeTempLibrary();
after(() => library.remove());

const VERSIONS = [3, 2] as const;
let made = 0;

async function epubFile(bytes: Buffer): Promise<string> {
  const file = join(library.dir, `book-${++made}.epub`);
  await writeFile(file, bytes);
  return file;
}

function inputFor(file: string, changes: Partial<ConvertInput> = {}): ConvertInput {
  const signal = new AbortController().signal;
  return { file, type: "epub", title: "Almanac", workDir: library.dir, signal, report: () => {}, ...changes };
}

async function markdownOf(options: EpubOptions = {}): Promise<string> {
  return epubConverter.convert(inputFor(await epubFile(makeEpub(options))));
}

const headingLines = (markdown: string): string[] => markdown.split("\n").filter((line) => line.startsWith("#"));

test("the converter is built in and reads only EPUB files", async () => {
  const { id, label, types, external, available } = epubConverter;
  assert.deepEqual(
    { id, label, types, external },
    { id: "epub", label: "EPUB, built in", types: ["epub"], external: false },
  );
  assert.deepEqual(await available(), { ok: true, version: null });
});

test("the EPUB 3 book gives its headings at each level, in spine order", async () => {
  const markdown = await markdownOf({ version: 3 });
  assert.deepEqual(structureOf(markdown).headings, { "1": 3, "2": 6 });
  assert.deepEqual(headingLines(markdown), [
    "# Salt and Rope",
    "## Knots",
    "# Lamps",
    "## Wicks",
    "## Glass",
    "# Charts",
    "## Soundings",
    "## Tides and Time",
    "## The Quiet Harbour",
  ]);
  assert.ok(markdown.indexOf("cover page") < markdown.indexOf("Copyright"));
});

test("the same book as EPUB 2 gives the same Markdown", async () => {
  const names = new AdmZip(makeEpub({ version: 2 })).getEntries().map((entry) => entry.entryName);
  assert.ok(names.includes("OEBPS/toc.ncx") && !names.includes("OEBPS/text/nav.xhtml"), "an EPUB 2 has no nav file");
  assert.equal(await markdownOf({ version: 2 }), await markdownOf({ version: 3 }));
});

test("contents, navigation and index pages are dropped, and cover and copyright pages stay", async () => {
  for (const version of VERSIONS) {
    const markdown = await markdownOf({ version });
    assert.doesNotMatch(markdown, /Listed chapter/, `contents page, EPUB ${version}`);
    assert.doesNotMatch(markdown, /Finding Your Way/, `navigation document, EPUB ${version}`);
    assert.doesNotMatch(markdown, /bowline, 12/, `index page, EPUB ${version}`);
    assert.match(markdown, /cover page/);
    assert.match(markdown, /Copyright by the Lantern Society/);
  }
});

test("a page that the landmarks or the guide name as a list is dropped", async () => {
  const named = ["toc", "index", "loi", "lot", "cover", "titlepage"].map((type) => ({
    file: `${type}.xhtml`,
    landmark: type,
    body: `<p>Words of the ${type} page.</p>`,
  }));
  for (const version of VERSIONS) {
    const markdown = await markdownOf({ version, pages: named });
    assert.equal(markdown, "Words of the cover page.\n\nWords of the titlepage page.\n", `EPUB ${version}`);
  }
});

test("a page whose own epub:type says contents or index is dropped", async () => {
  const markdown = await markdownOf({
    pages: [
      { file: "a.xhtml", bodyType: "backmatter index", body: "<p>Marked on the body.</p>" },
      { file: "b.xhtml", body: '<section epub:type="toc"><p>Marked on a section.</p></section>' },
      { file: "c.xhtml", body: '<h1>Lists</h1><nav epub:type="toc"><ol><li>Marked on a nav.</li></ol></nav>' },
      {
        file: "d.xhtml",
        body: '<section epub:type="chapter"><h1>Sails</h1><nav epub:type="toc"><p>In short</p></nav><p>Cloth.</p></section>',
      },
    ],
  });
  assert.equal(markdown, "# Sails\n\nCloth.\n");
});

test("a page with no heading gets the label of its entry in the contents", async () => {
  const pages = [
    { file: "a.xhtml", toc: "Harbour\n   Walls", body: "<p>Stone.</p>" },
    { file: "b.xhtml", toc: "Not this label", depth: 2, body: "<h2>Own Title</h2><p>Kept as it is.</p>" },
    { file: "c.xhtml", toc: "Level Three", depth: 3, body: "<p>Third.</p>" },
    { file: "d.xhtml", toc: "Level Four", depth: 4, body: "<p>Fourth.</p>" },
    { file: "e.xhtml", toc: "Only A Place", fragment: "here", body: '<p id="here">No title.</p>' },
    { file: "f.xhtml", toc: "Drawn Title", body: '<h1><img src="t.png" alt="art"/></h1><p>Drawn.</p>' },
    { file: "g.xhtml", body: "<p>Not in the contents.</p>" },
  ];
  for (const version of VERSIONS) {
    assert.equal(
      await markdownOf({ version, pages }),
      [
        "# Harbour Walls",
        "Stone.",
        "## Own Title",
        "Kept as it is.",
        "### Level Three",
        "Third.",
        "### Level Four",
        "Fourth.",
        "No title.",
        "# Drawn Title",
        "Drawn.",
        "Not in the contents.",
      ].join("\n\n") + "\n",
      `EPUB ${version}`,
    );
  }
});

test("a contents entry that stands in no list still gives a first level heading", async () => {
  const nav = '<html><body><nav epub:type="toc"><p><a href="a.xhtml">Bare Entry</a></p></nav></body></html>';
  const pages = [{ file: "a.xhtml", body: "<p>Text.</p>" }];
  assert.equal(await markdownOf({ pages, extra: { "OEBPS/text/nav.xhtml": nav } }), "# Bare Entry\n\nText.\n");
});

test("prefixed tags in the files that describe the book read as plain ones", async () => {
  const zip = new AdmZip(makeEpub({ version: 2 }));
  const prefixTags = (name: string, prefix: string): void => {
    const xml = zip.readAsText(name).replace(/<(\/?)([a-zA-Z]+)(?=[\s/>])/g, `<$1${prefix}:$2`);
    zip.updateFile(name, Buffer.from(xml, "utf8"));
  };
  prefixTags("META-INF/container.xml", "ocf");
  prefixTags("OEBPS/content.opf", "opf");
  prefixTags("OEBPS/toc.ncx", "ncx");
  assert.match(zip.readAsText("META-INF/container.xml"), /<ocf:rootfile /);
  assert.match(zip.readAsText("OEBPS/content.opf"), /<opf:itemref .*<opf:reference /s);
  assert.match(zip.readAsText("OEBPS/toc.ncx"), /<ncx:navPoint>.*<\/ncx:navPoint>/s);

  const markdown = await epubConverter.convert(inputFor(await epubFile(zip.toBuffer())));
  assert.equal(markdown, await markdownOf({ version: 2 }));
});

test("an entry label in a CDATA section becomes the heading", async () => {
  const pages = [{ file: "a.xhtml", toc: "<![CDATA[Ropes & <Knots>]]>", body: "<p>Text.</p>" }];
  for (const version of VERSIONS) {
    assert.equal(await markdownOf({ version, pages }), "# Ropes & <Knots>\n\nText.\n", `EPUB ${version}`);
  }
});

const ONE_CHAPTER = "<h1>Chapter One</h1><p>Text one.</p>";

test("a pointer at a list inside a one file book removes only that list", async () => {
  const lists = [
    '<div id="toc"><p>Listed chapter</p></div>',
    '<nav id="toc"><p>Listed chapter</p></nav>',
    '<nav epub:type="toc" id="toc"><p>Listed chapter</p></nav>',
    '<section id="toc"><p>Listed chapter</p></section>',
    '<aside id="toc"><p>Listed chapter</p></aside>',
    '<ol id="toc"><li>Listed chapter</li></ol>',
    '<ul id="toc"><li>Listed chapter</li></ul>',
    '<dl id="toc"><dt>Listed chapter</dt></dl>',
    '<table id="toc"><tr><td>Listed chapter</td></tr></table>',
  ];
  for (const version of VERSIONS) {
    for (const list of lists) {
      const body = `${list}${ONE_CHAPTER}`;
      const pages = [{ file: "book.xhtml", landmark: "toc", landmarkFragment: "toc", body }];
      assert.equal(await markdownOf({ version, pages }), "# Chapter One\n\nText one.\n", `EPUB ${version}: ${list}`);
    }
  }
});

test("a list that opens a one file book goes alone, with no pointer at it", async () => {
  for (const version of VERSIONS) {
    for (const list of ['<nav epub:type="toc"><p>Listed chapter</p></nav>', '<section epub:type="index"><p>Listed chapter</p></section>']) {
      const pages = [{ file: "book.xhtml", body: `${list}${ONE_CHAPTER}` }];
      assert.equal(await markdownOf({ version, pages }), "# Chapter One\n\nText one.\n", `EPUB ${version}: ${list}`);
    }
  }
});

test("a pointer drops a whole file only with no fragment or when it names the body", async () => {
  const chapter = (landmarkFragment: string) => [
    { file: "book.xhtml", landmark: "toc", landmarkFragment, body: '<h1 id="start">Chapter One</h1><p>Text one.</p>' },
  ];
  const listPage = { file: "list.xhtml", landmark: "toc", body: "<p>Listed chapter</p>" };
  const marked = { "OEBPS/text/list.xhtml": '<html><body id="all"><p>Listed chapter</p></body></html>' };
  for (const version of VERSIONS) {
    // A heading is no list, and an id that the page does not hold names nothing.
    for (const fragment of ["start", "missing"]) {
      const markdown = await markdownOf({ version, pages: chapter(fragment) });
      assert.equal(markdown, "# Chapter One\n\nText one.\n", `EPUB ${version}: ${fragment}`);
    }
    const atBody = { version, pages: [COVER, { ...listPage, landmarkFragment: "all" }], extra: marked };
    assert.equal(await markdownOf(atBody), "The Tidewater Almanac, cover page.\n", `body, EPUB ${version}`);
    const atFile = { version, pages: [COVER, listPage] };
    assert.equal(await markdownOf(atFile), "The Tidewater Almanac, cover page.\n", `file, EPUB ${version}`);
  }
});

test("a styled paragraph of the class chapt becomes a heading", async () => {
  const pages = [{ file: "a.xhtml", body: '<p class="chapt">Moorings</p><p>A line to the quay.</p>' }];
  assert.equal(await markdownOf({ pages }), "## Moorings\n\nA line to the quay.\n");
});

test("an href with an encoded space resolves from a package file in a sub folder", async () => {
  const pages = [
    { file: "the harbour log.xhtml", toc: "Harbour Log", body: "<p>Logged.</p>" },
    { file: "100%.xhtml", href: "100%.xhtml", toc: "Full Sail", body: "<p>Sailed.</p>" },
  ];
  assert.match(new AdmZip(makeEpub({ pages })).readAsText("OEBPS/content.opf"), /text\/the%20harbour%20log\.xhtml/);
  for (const version of VERSIONS) {
    assert.equal(
      await markdownOf({ version, pages }),
      "# Harbour Log\n\nLogged.\n\n# Full Sail\n\nSailed.\n",
      `EPUB ${version}`,
    );
  }
});

// A compression method that no program knows, written in both headers of one entry.
function withUnknownCompression(bytes: Buffer, name: string): Buffer {
  const copy = Buffer.from(bytes);
  for (let at = copy.indexOf(name); at !== -1; at = copy.indexOf(name, at + 1)) {
    // The name stands 30 bytes into a local header and 46 bytes into a central one.
    if (copy.readUInt32LE(at - 30) === 0x04034b50) copy.writeUInt16LE(99, at - 30 + 8);
    if (at >= 46 && copy.readUInt32LE(at - 46) === 0x02014b50) copy.writeUInt16LE(99, at - 46 + 10);
  }
  return copy;
}

function encryptionOf(uri: string): Record<string, string> {
  return {
    "META-INF/encryption.xml": `<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
<enc:EncryptedData><enc:CipherData><enc:CipherReference URI="${uri}"/></enc:CipherData></enc:EncryptedData>
</encryption>`,
  };
}

test("each file that cannot be read gives one plain sentence with no folder of the machine", async () => {
  const ghost = new AdmZip(makeEpub());
  const opf = ghost.readAsText("OEBPS/content.opf").replace('idref="page-3"', 'idref="ghost"');
  ghost.updateFile("OEBPS/content.opf", Buffer.from(opf, "utf8"));

  const cases: [bytes: Buffer, message: string][] = [
    [
      makeEpub({ leaveOut: ["META-INF/container.xml"] }),
      "this EPUB has no META-INF/container.xml, so its package file cannot be found",
    ],
    [makeEpub({ leaveOut: ["OEBPS/content.opf"] }), "this EPUB has no package file"],
    [makeEpub({ pages: [] }), "the reading order of this EPUB is empty"],
    [
      makeEpub({ leaveOut: ["OEBPS/text/ch2.xhtml"] }),
      "this EPUB lists text/ch2.xhtml in its reading order, but the archive does not hold it",
    ],
    [ghost.toBuffer(), 'the reading order of this EPUB names "ghost", which its package does not list'],
    [
      makeEpub({ extra: encryptionOf("OEBPS/text/ch1.xhtml") }),
      "this EPUB is protected by DRM, so its text cannot be read",
    ],
    [Buffer.from("these are only words, not an archive"), "this file cannot be opened as an EPUB archive"],
    [
      withUnknownCompression(makeEpub(), "OEBPS/text/ch1.xhtml"),
      "this EPUB is damaged: OEBPS/text/ch1.xhtml cannot be unpacked",
    ],
  ];
  for (const [bytes, message] of cases) {
    const file = await epubFile(bytes);
    await assert.rejects(epubConverter.convert(inputFor(file)), (error: Error) => {
      assert.ok(error instanceof ConverterFailed, `${message}: ${error.message}`);
      assert.equal(error.message, message);
      assert.ok(!error.message.includes(library.dir) && !error.message.includes(tmpdir()));
      return true;
    });
  }
});

test("an encryption file that names only a font does not stop the conversion", async () => {
  const markdown = await markdownOf({ extra: encryptionOf("OEBPS/fonts/quay.otf") });
  assert.equal(markdown, await markdownOf());
});

test("no image line, script text or style text reaches the Markdown", async () => {
  const markdown = await markdownOf({
    pages: [
      COVER,
      { file: "plate.xhtml", body: '<div><svg><text>drawn words</text></svg><img src="p.png" alt="plate"/></div>' },
      {
        file: "a.xhtml",
        body: `<script>const scripted = 1;</script><style>.styled { color: red }</style>
<p>See <img src="b.png" alt="the buoy"/> here.</p><pre><code>![chart](chart.png)\nend</code></pre>`,
      },
    ],
  });
  assert.doesNotMatch(markdown, /!\[|scripted|styled|drawn words|\.png/);
  assert.match(markdown, /See here\./);
  assert.doesNotMatch(markdown, /\n{3}/);
  assert.ok(markdown.endsWith("\n") && !markdown.endsWith("\n\n"));
});

test("a tag that closes itself does not swallow the text after it", async () => {
  const body = `<h2><a id="h"/>Anchored</h2><p><a id="p1"/>First line.</p><p>Second <em id="x"/>line.</p>
<p class="chapt"/><p>Third line.</p>`;
  assert.equal(
    await markdownOf({ pages: [{ file: "a.xhtml", body }] }),
    "## Anchored\n\nFirst line.\n\nSecond line.\n\nThird line.\n",
  );
});

test("a content file with no markup gives no text and does not stop the book", async () => {
  for (const content of ["", " \n ", "stray words"]) {
    const markdown = await markdownOf({ pages: [COVER, PAGES[1]!], extra: { "OEBPS/text/cover.xhtml": content } });
    assert.equal(markdown, "Copyright by the Lantern Society, all rights reserved.\n", JSON.stringify(content));
  }
});

test("a title with a line break stays one heading line", async () => {
  const body = "<h1>Chapter One<br/><span>The Harbour</span></h1><h2><br/></h2><p>Text.</p>";
  assert.equal(await markdownOf({ pages: [{ file: "a.xhtml", body }] }), "# Chapter One The Harbour\n\nText.\n");
});

test("each table row is one line with a bar between its cells", async () => {
  const body = `<table>
<thead><tr><th>Knot</th><th>Use</th></tr></thead>
<tbody>
<tr><td><p>Bowline</p></td>
<td><p>Holds a loop.</p><p>Never slips.</p></td></tr>
<tr><td></td><td>Hitch</td></tr>
</tbody></table><p>After.</p>`;
  assert.equal(
    await markdownOf({ pages: [{ file: "a.xhtml", body }] }),
    "Knot | Use\nBowline | Holds a loop. Never slips.\n| Hitch\n\nAfter.\n",
  );
});

test("a code listing with no code tag is fenced as it is written", async () => {
  const body = `<pre># read the tables
    tides --all *.csv</pre><pre><code class="language-js">const a = 1;</code></pre><pre>\`\`\`\nfenced\n\`\`\`</pre>`;
  const markdown = await markdownOf({ pages: [{ file: "a.xhtml", body }] });
  assert.equal(
    markdown,
    "```\n# read the tables\n    tides --all *.csv\n```\n\n```js\nconst a = 1;\n```\n\n~~~\n```\nfenced\n```\n~~~\n",
  );
  assert.equal(structureOf(markdown).headingsTotal, 0);
});

test("the progress counts every file of the spine", async () => {
  const reports: ConvertProgress[] = [];
  const file = await epubFile(makeEpub());
  await epubConverter.convert(inputFor(file, { report: (progress) => reports.push(progress) }));
  const total = PAGES.length + 1; // the pages and the navigation document
  assert.deepEqual(
    reports,
    Array.from({ length: total }, (_, at) => ({ done: at + 1, total, unit: "files" })),
  );
});

test("an aborted signal stops the conversion with its reason", async () => {
  const file = await epubFile(makeEpub());
  const reason = new Error("cancelled by the test");
  const already = new AbortController();
  already.abort(reason);
  await assert.rejects(epubConverter.convert(inputFor(file, { signal: already.signal })), (error) => error === reason);

  // A cancel that arrives from outside, while the conversion runs.
  const later = new AbortController();
  const done: number[] = [];
  const report = (progress: ConvertProgress): void => {
    done.push(progress.done);
    if (progress.done === 1) setImmediate(() => later.abort(reason));
  };
  const run = epubConverter.convert(inputFor(file, { signal: later.signal, report }));
  await assert.rejects(run, (error) => error === reason);
  assert.deepEqual(done, [1]);
});

test("the converter writes nothing", async () => {
  const workDir = join(library.dir, "job");
  await mkdir(workDir);
  const file = join(workDir, "dropped.epub");
  await writeFile(file, makeEpub());
  const listing = async (): Promise<string[]> => (await readdir(library.dir, { recursive: true })).sort();
  const before = await listing();
  const bytes = await readFile(file);

  await epubConverter.convert(inputFor(file, { workDir }));

  assert.deepEqual(await listing(), before);
  assert.deepEqual(await readFile(file), bytes);
});
