// Writes a small PDF by hand: pages of text in three sizes, and bookmarks in two levels. No package is used.
// All text is invented.
export type PdfSection = { title: string; level: 1 | 2; paragraphs: string[] };

const escapeText = (text: string) => text.replace(/[\\()]/g, (char) => `\\${char}`);

export type PdfOptions = {
  bookmarks?: boolean;
  // The font size of each title, when a test needs sizes that disagree with the bookmark levels.
  titleSizes?: number[];
  // The title of each bookmark, when it is not the text on its page.
  bookmarkTitles?: string[];
  // The pages that get no text at all, like a scanned page.
  blankPages?: number[];
  // A small picture on every page.
  pictures?: boolean;
};

export function makePdf(sections: PdfSection[], options: PdfOptions = {}): Uint8Array {
  const bookmarks = options.bookmarks ?? true;
  // One page for each section keeps the destinations simple.
  const pageCount = sections.length;
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  // Object numbers: 1 catalog, 2 pages, 3 font, then a page and its content for each section, then the outline.
  const pageId = (i: number) => 4 + i * 2;
  const contentId = (i: number) => 5 + i * 2;
  const outlineRoot = 4 + pageCount * 2;
  const itemId = (i: number) => outlineRoot + 1 + i;
  // The picture is the last object, so no other number moves.
  const pictureId = bookmarks ? itemId(pageCount) : outlineRoot;
  const pictureResource = options.pictures ? ` /XObject << /Im1 ${pictureId} 0 R >>` : "";

  add(`<< /Type /Catalog /Pages 2 0 R${bookmarks ? ` /Outlines ${outlineRoot} 0 R /PageMode /UseOutlines` : ""} >>`);
  add(`<< /Type /Pages /Count ${pageCount} /Kids [${sections.map((_, i) => `${pageId(i)} 0 R`).join(" ")}] >>`);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");

  sections.forEach((section, i) => {
    const size = options.titleSizes?.[i] ?? (section.level === 1 ? 24 : 16);
    const lines = [`BT /F1 ${size} Tf 72 720 Td (${escapeText(section.title)}) Tj ET`];
    let y = 690;
    for (const paragraph of section.paragraphs) {
      // A line of 80 characters fits the page at 11 points.
      const words = paragraph.split(" ");
      let line = "";
      const flush = () => {
        if (!line) return;
        lines.push(`BT /F1 11 Tf 72 ${y} Td (${escapeText(line)}) Tj ET`);
        y -= 15;
        line = "";
      };
      for (const word of words) {
        if ((line + " " + word).trim().length > 80) flush();
        line = (line + " " + word).trim();
      }
      flush();
      y -= 10;
    }
    const text = options.blankPages?.includes(i) ? [] : lines;
    const picture = options.pictures ? ["q 200 0 0 200 72 200 cm /Im1 Do Q"] : [];
    const stream = [...text, ...picture].join("\n");
    add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >>${pictureResource} >> /Contents ${contentId(i)} 0 R >>`,
    );
    add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
  });

  if (bookmarks) {
    // The tree: each level 2 section is a child of the level 1 section before it.
    const parentOf = sections.map((section, i) => {
      if (section.level === 1) return -1;
      for (let j = i - 1; j >= 0; j--) if (sections[j]!.level === 1) return j;
      return -1;
    });
    const childrenOf = (parent: number) => sections.map((_, i) => i).filter((i) => parentOf[i] === parent);
    const top = childrenOf(-1);
    add(
      `<< /Type /Outlines /First ${itemId(top[0]!)} 0 R /Last ${itemId(top.at(-1)!)} 0 R /Count ${sections.length} >>`,
    );
    sections.forEach((section, i) => {
      const siblings = childrenOf(parentOf[i]!);
      const at = siblings.indexOf(i);
      const children = childrenOf(i);
      const parts = [
        `/Title (${escapeText(options.bookmarkTitles?.[i] ?? section.title)})`,
        `/Parent ${parentOf[i] === -1 ? outlineRoot : itemId(parentOf[i]!)} 0 R`,
        `/Dest [${pageId(i)} 0 R /XYZ 72 740 0]`,
      ];
      if (at > 0) parts.push(`/Prev ${itemId(siblings[at - 1]!)} 0 R`);
      if (at < siblings.length - 1) parts.push(`/Next ${itemId(siblings[at + 1]!)} 0 R`);
      if (children.length) {
        parts.push(`/First ${itemId(children[0]!)} 0 R`, `/Last ${itemId(children.at(-1)!)} 0 R`, `/Count ${children.length}`);
      }
      add(`<< ${parts.join(" ")} >>`);
    });
  }

  if (options.pictures) {
    const pixels = "\xff\x00\x00\x00\xff\x00\x00\x00\xff\xff\xff\x00";
    add(
      `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`,
    );
  }

  let body = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

export const SAMPLE: PdfSection[] = [
  { title: "Tide Tables", level: 1, paragraphs: ["The harbour master keeps the tide tables in a tin box under the chart desk. Every dawn a new line is added in pencil."] },
  { title: "Spring tides", level: 2, paragraphs: ["A spring tide lifts the ferry above the second mooring ring, so the gangway is set one notch higher that week."] },
  { title: "Neap tides", level: 2, paragraphs: ["At neap tide the sandbar shows for an hour, and the pilot boat waits in the outer channel until it is covered."] },
  { title: "Lamp Room", level: 1, paragraphs: ["The lamp room is swept before dusk. The keeper trims the wick and writes the hour in the green ledger."] },
  { title: "Spare lenses", level: 2, paragraphs: ["Two spare lenses rest in felt on the upper shelf, and each one is turned a quarter every month."] },
];
