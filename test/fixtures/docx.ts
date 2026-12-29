// Makes the bytes of a small Word file at test time, from invented blocks. Only the parts that a reader of
// the text needs are written: no theme, no settings and no fonts.
import AdmZip from "adm-zip";

export type DocxBlock =
  | { kind: "heading"; level: 0 | 1 | 2 | 3 | 4 | 5 | 6; text: string } // level 0 is the style "Title"
  | { kind: "paragraph"; text: string; bold?: string }
  | { kind: "item"; text: string }
  | { kind: "row"; cells: string[] } // rows that follow each other are one table
  | { kind: "image" }
  | { kind: "link"; to: string; text: string | null }; // with no text, the link holds the picture

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const RELATIONS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const DRAWING = "http://schemas.openxmlformats.org/drawingml/2006";

// One white pixel.
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9BUNFygAAAABJRU5ErkJggg==";

// A Word in another language gives its styles other ids, and keeps these English names.
const styleId = (level: number): string => (level === 0 ? "Ttulo" : `Ttulo${level}`);
const styleName = (level: number): string => (level === 0 ? "Title" : `heading ${level}`);

const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const run = (text: string, bold = false): string =>
  `<w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t xml:space="preserve">${escape(text)}</w:t></w:r>`;

const paragraph = (runs: string, properties = ""): string =>
  `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}${runs}</w:p>`;

const picture =
  `<w:r><w:drawing><wp:inline><wp:docPr id="1" name="Picture 1" descr="A lighthouse"/><a:graphic><a:graphicData>` +
  `<pic:pic><pic:blipFill><a:blip r:embed="rId2"/></pic:blipFill></pic:pic>` +
  `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;

// The id of a link in the relations of the document: one per link, after the one of the picture.
const linkId = (index: number): string => `rId${index + 10}`;

function body(blocks: readonly DocxBlock[]): string {
  const parts: string[] = [];
  let rows: string[] = [];
  let links = 0;
  const closeTable = (): void => {
    if (rows.length) parts.push(`<w:tbl>${rows.join("")}</w:tbl>`);
    rows = [];
  };
  for (const block of blocks) {
    if (block.kind === "row") {
      rows.push(`<w:tr>${block.cells.map((cell) => `<w:tc>${paragraph(run(cell))}</w:tc>`).join("")}</w:tr>`);
      continue;
    }
    closeTable();
    if (block.kind === "heading") {
      parts.push(paragraph(run(block.text), `<w:pStyle w:val="${styleId(block.level)}"/>`));
    } else if (block.kind === "paragraph") {
      parts.push(paragraph(run(block.text) + (block.bold ? run(block.bold, true) : "")));
    } else if (block.kind === "item") {
      parts.push(paragraph(run(block.text), `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`));
    } else if (block.kind === "link") {
      const held = block.text === null ? picture : run(block.text);
      parts.push(paragraph(`<w:hyperlink r:id="${linkId(links++)}">${held}</w:hyperlink>`));
    } else {
      parts.push(paragraph(picture));
    }
  }
  closeTable();
  return parts.join("");
}

export function makeDocx(blocks: readonly DocxBlock[]): Buffer {
  const zip = new AdmZip();
  const add = (name: string, xml: string): void => {
    zip.addFile(name, Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${xml}`));
  };
  add(
    "[Content_Types].xml",
    `<Types xmlns="${PACKAGE}/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Default Extension="png" ContentType="image/png"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`,
  );
  add(
    "_rels/.rels",
    `<Relationships xmlns="${PACKAGE}/relationships">` +
      `<Relationship Id="rId1" Type="${RELATIONS}/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`,
  );
  add(
    "word/document.xml",
    `<w:document xmlns:w="${WORD}" xmlns:r="${RELATIONS}" xmlns:wp="${DRAWING}/wordprocessingDrawing" ` +
      `xmlns:a="${DRAWING}/main" xmlns:pic="${DRAWING}/picture"><w:body>${body(blocks)}</w:body></w:document>`,
  );
  const styles = [0, 1, 2, 3, 4, 5, 6].map(
    (level) => `<w:style w:type="paragraph" w:styleId="${styleId(level)}"><w:name w:val="${styleName(level)}"/></w:style>`,
  );
  add("word/styles.xml", `<w:styles xmlns:w="${WORD}">${styles.join("")}</w:styles>`);
  // Without this part a list item reads as a plain paragraph.
  add(
    "word/numbering.xml",
    `<w:numbering xmlns:w="${WORD}">` +
      `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>` +
      `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
  );
  const links = blocks.flatMap((block) => (block.kind === "link" ? [block.to] : []));
  add(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="${PACKAGE}/relationships">` +
      `<Relationship Id="rId2" Type="${RELATIONS}/image" Target="media/image1.png"/>` +
      links
        .map((to, i) => `<Relationship Id="${linkId(i)}" Type="${RELATIONS}/hyperlink" Target="${escape(to)}" TargetMode="External"/>`)
        .join("") +
      `</Relationships>`,
  );
  zip.addFile("word/media/image1.png", Buffer.from(PIXEL, "base64"));
  return zip.toBuffer();
}
