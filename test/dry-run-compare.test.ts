// The dry run with two converters beside each other, what stops a wrong use of --compare and what a dry
// run leaves behind. All text is invented.
import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { makeTempLibrary } from "./fixtures/library.ts";
import { makePdf, type PdfSection } from "./fixtures/pdf.ts";
import { cli } from "./helpers/library-commands.ts";

// The bookmarks say one chapter with three parts, and the font sizes of the titles say the opposite.
const SECTIONS: PdfSection[] = [
  { title: "Harbour Notes", level: 1, paragraphs: ["The harbour keeper writes one page for every week."] },
  { title: "Slipway", level: 2, paragraphs: ["The master paints the slipway rail green before autumn."] },
  { title: "Chart Room", level: 2, paragraphs: ["The mate rolls each old chart and ties it with a ribbon."] },
  { title: "Rope Store", level: 2, paragraphs: ["The cook hangs the spare ropes beside the copper stove."] },
];

let library: Awaited<ReturnType<typeof makeTempLibrary>>;
let pdf: string;
before(async () => {
  library = await makeTempLibrary();
  pdf = join(library.dir, "harbour-notes.pdf");
  writeFileSync(pdf, makePdf(SECTIONS, { bookmarks: true, titleSizes: [14, 22, 22, 22] }));
});
after(() => library.remove());

const importPdf = (...extra: string[]) => cli(library.dir, "import", pdf, "--shelf", "product", ...extra);

function dryRunOf(...extra: string[]): string[] {
  const result = importPdf("--dry-run", ...extra);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trimEnd().split("\n");
}

const foldersLeft = () => readdirSync(join(library.dir, "tmp")).filter((name) => name.startsWith("dry-"));

test("--compare puts the two converters side by side, each with its own heading counts", () => {
  const lines = dryRunOf("--compare", "liteparse,pdf-inspector");
  // The numbers end where the name of their converter ends.
  assert.deepEqual(lines.slice(0, 5), [
    "type: pdf",
    "                             liteparse  pdf-inspector",
    "headings                             4              3",
    "headings of level 1                  1              2",
    "headings of level 2                  3              1",
  ]);
  assert.deepEqual(
    lines.slice(5).map((line) => line.split(/ {2,}/)[0]),
    ["words", "longest run with no heading", "chunks", "tiny chunks", "oversized chunks"],
  );
});

test("a dry run with no --compare prints the structure of the default converter", () => {
  const lines = dryRunOf();
  assert.deepEqual(lines.slice(0, 3), [
    "type: pdf",
    "headings: 4 (by level 1: 1, 2: 3)",
    "words: 40, longest run with no heading: 12",
  ]);
  assert.match(lines[3]!, /^chunks: 4, /);
});

test("each wrong use of --compare stops with its own sentence and exit code 1", () => {
  const wrong: [string[], string][] = [
    [["--compare", "liteparse,pdf-inspector"], "--compare works only in a dry run, so add --dry-run or leave --compare out."],
    [
      ["--dry-run", "--compare", "liteparse,pdf-inspector,marker"],
      "--compare takes two converters at most, for example --compare liteparse,pdf-inspector.",
    ],
    [["--dry-run", "--compare", "liteparse,nothing"], 'there is no converter "nothing". See them with: node src/cli.ts converters'],
    [
      ["--dry-run", "--compare", "liteparse,pdf-inspector", "--converter", "liteparse"],
      "--converter and --compare do not go together, because --compare names the converters itself.",
    ],
  ];
  for (const [extra, sentence] of wrong) {
    const result = importPdf(...extra);
    assert.equal(result.status, 1, `${extra.join(" ")}: ${result.stdout}`);
    assert.equal(result.stderr.trim(), sentence, extra.join(" "));
  }
});

test("no dry run leaves its folder in tmp, not even one that fails", () => {
  dryRunOf();
  assert.deepEqual(foldersLeft(), []);
  dryRunOf("--compare", "liteparse,pdf-inspector");
  assert.deepEqual(foldersLeft(), []);
  // The first run has made its folder and its files when the second converter refuses the PDF.
  const failed = importPdf("--dry-run", "--compare", "liteparse,docx");
  assert.equal(failed.status, 1, failed.stdout);
  assert.deepEqual(foldersLeft(), []);
});
