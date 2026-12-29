// Makes small EPUB files with invented text, so no test reads a real book and no binary file is stored.
import AdmZip from "adm-zip";

export type EpubPage = {
  file: string; // the name in the text folder of the archive
  body: string; // what stands between the body tags
  bodyType?: string; // the epub:type of the body tag
  toc?: string; // the label of its entry in the table of contents
  depth?: number; // how deep that entry sits, from 1
  fragment?: string; // makes the entry point at a place inside the file
  landmark?: string; // its type in the landmarks (EPUB 3) or in the guide (EPUB 2)
  landmarkFragment?: string; // makes that pointer name a place inside the file
  href?: string; // how the package and the contents write its name, percent encoded unless given
};

export type EpubOptions = {
  version?: 2 | 3;
  pages?: EpubPage[]; // in the order of the spine
  leaveOut?: string[]; // entry names that the archive does not get
  extra?: Record<string, string>; // more entries, by name
};

export const COVER: EpubPage = { file: "cover.xhtml", body: "<div><p>The Tidewater Almanac, cover page.</p></div>" };

export const PAGES: EpubPage[] = [
  COVER,
  { file: "copyright.xhtml", body: "<p>Copyright by the Lantern Society, all rights reserved.</p>" },
  {
    file: "contents.xhtml",
    body: "<h1>Contents</h1><ul><li><a href='ch1.xhtml'>Listed chapter</a></li></ul>",
    landmark: "toc",
  },
  {
    file: "ch1.xhtml",
    toc: "Salt and Rope",
    body: "<h1>Salt and Rope</h1><p>Rope stays dry in a loft.</p><h2>Knots</h2><p>A bowline holds.</p>",
  },
  {
    file: "ch2.xhtml",
    toc: "Lamps",
    body: "<h1>Lamps</h1><p>A lamp burns oil.</p><h2>Wicks</h2><p>Trim them.</p><h2>Glass</h2><p>Wipe it.</p>",
  },
  {
    file: "ch3.xhtml",
    toc: "Charts",
    body: "<h1>Charts</h1><p>A chart shows depth.</p><h2>Soundings</h2><p>Read them aloud.</p>",
  },
  {
    file: "styled.xhtml",
    toc: "Tides and Time",
    body: '<p class="chapt">Tides and Time</p><p>The water turns twice a day.</p>',
  },
  {
    file: "harbour.xhtml",
    toc: "The Quiet Harbour",
    depth: 2,
    body: "<p>Boats rest behind the wall.</p>",
  },
  {
    file: "index.xhtml",
    bodyType: "index",
    landmark: "index",
    body: "<h1>Index</h1><p>bowline, 12; wick, 14</p>",
  },
];

type Entry = { label: string; href: string; children: Entry[] };

function hrefOf(page: EpubPage): string {
  return page.href ?? encodeURIComponent(page.file);
}

function pointerOf(page: EpubPage): string {
  return page.landmarkFragment ? `${hrefOf(page)}#${page.landmarkFragment}` : hrefOf(page);
}

function tableOfContents(pages: EpubPage[], folder: string): Entry[] {
  const root: Entry[] = [];
  const open = [root];
  for (const page of pages) {
    if (page.toc === undefined) continue;
    open.length = Math.min(page.depth ?? 1, open.length);
    const fragment = page.fragment ? `#${page.fragment}` : "";
    const entry: Entry = { label: page.toc, href: `${folder}${hrefOf(page)}${fragment}`, children: [] };
    open.at(-1)!.push(entry);
    open.push(entry.children);
  }
  return root;
}

function xhtml(body: string, bodyType?: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title/><link rel="stylesheet" href="../book.css"/></head>
<body${bodyType ? ` epub:type="${bodyType}"` : ""}>
${body}
</body>
</html>`;
}

// The landmarks stand before the contents, so only the manifest says that this page is the navigation.
function navDocument(pages: EpubPage[]): string {
  const list = (entries: Entry[]): string =>
    `<ol>${entries
      .map((e) => `<li><a href="${e.href}">${e.label}</a>${e.children.length ? list(e.children) : ""}</li>`)
      .join("")}</ol>`;
  const landmarks = pages
    .filter((page) => page.landmark)
    .map((page) => `<li><a epub:type="${page.landmark}" href="${pointerOf(page)}">${page.landmark}</a></li>`);
  return xhtml(`<h1>Finding Your Way</h1>
<nav epub:type="landmarks"><ol>${landmarks.join("")}</ol></nav>
<nav epub:type="toc">${list(tableOfContents(pages, ""))}</nav>`);
}

function ncxDocument(pages: EpubPage[]): string {
  const points = (entries: Entry[]): string =>
    entries
      .map(
        (e) =>
          `<navPoint><navLabel><text>${e.label}</text></navLabel><content src="${e.href}"/>${points(e.children)}</navPoint>`,
      )
      .join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<navMap>${points(tableOfContents(pages, "text/"))}</navMap>
</ncx>`;
}

function packageDocument(version: 2 | 3, pages: EpubPage[]): string {
  const item = (id: string, href: string, type: string, extra = ""): string =>
    `<item id="${id}" href="${href}" media-type="${type}"${extra}/>`;
  // The manifest is in the order of the names, so only the spine says in which order the book is read.
  const items = pages
    .map((page, at) => ({ id: `page-${at}`, href: `text/${hrefOf(page)}` }))
    .sort((a, b) => (a.href < b.href ? -1 : 1))
    .map((page) => item(page.id, page.href, "application/xhtml+xml"));
  const spine = pages.map((_, at) => `<itemref idref="page-${at}"/>`);
  if (version === 3) {
    items.push(item("nav", "text/nav.xhtml", "application/xhtml+xml", ' properties="nav"'));
    if (pages.length) spine.splice(2, 0, '<itemref idref="nav"/>');
  } else {
    items.push(item("ncx", "toc.ncx", "application/x-dtbncx+xml"));
  }
  const references = pages
    .filter((page) => page.landmark)
    .map((page) => `<reference type="${page.landmark}" href="text/${pointerOf(page)}"/>`);
  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="${version}.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">made-up</dc:identifier></metadata>
<manifest>${items.join("\n")}</manifest>
<spine>${spine.join("")}</spine>
${version === 2 ? `<guide>${references.join("")}</guide>` : ""}
</package>`;
}

export function makeEpub({ version = 3, pages = PAGES, leaveOut = [], extra = {} }: EpubOptions = {}): Buffer {
  const entries: Record<string, string> = {
    mimetype: "application/epub+zip",
    "META-INF/container.xml": `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
    "OEBPS/content.opf": packageDocument(version, pages),
    ...(version === 3 ? { "OEBPS/text/nav.xhtml": navDocument(pages) } : { "OEBPS/toc.ncx": ncxDocument(pages) }),
    ...Object.fromEntries(pages.map((page) => [`OEBPS/text/${page.file}`, xhtml(page.body, page.bodyType)])),
    ...extra,
  };

  // The format wants "mimetype" first, and without this option the archive is sorted by name.
  const zip = new AdmZip(undefined, { noSort: true });
  for (const [name, text] of Object.entries(entries)) {
    if (!leaveOut.includes(name)) zip.addFile(name, Buffer.from(text, "utf8"));
  }
  return zip.toBuffer();
}
