// A saved web page: defuddle finds the main article in it, and leaves out what stands around it.
import { structureOf } from "./structure.ts";
import { available, readText, tidy } from "./text.ts";
import { type Converter, ConverterFailed } from "./types.ts";

// defuddle writes every h1 as an h2, and drops the one that repeats the title of the page. So each h1
// carries a mark through it, and gets its level back afterwards.
const MARK = "\uE000";

// A link that was relative on the page points at the made up address of the page afterwards. Its words stay
// and its address goes, because it leads nowhere.
const MADE_UP_LINK = /\[((?:\\.|[^\[\]\\])*)\]\(https:\/\/page\.invalid\/[^()\s]*(?:\s+"[^"]*")?\)/g;

// The project has no browser types, so the little of a node that is read is named here.
type PageNode = { nodeType: number; textContent: string | null; childNodes: ArrayLike<PageNode> };

// The mark goes inside the first words of the heading. As a node of its own beside a linked heading, it
// makes the library drop the link together with its words.
function markWords(node: PageNode): boolean {
  if (node.nodeType !== 3) return Array.from(node.childNodes).some(markWords);
  if (!node.textContent?.trim()) return false;
  node.textContent = MARK + node.textContent;
  return true;
}

export const htmlConverter: Converter = {
  id: "html",
  label: "Web page, the main article",
  types: ["html"],
  external: false,
  available,
  convert: async (input) => {
    input.signal.throwIfAborted();
    // Both libraries are loaded here, so a command that converts no web page does not wait for them.
    const [{ Defuddle }, { parseHTML }] = await Promise.all([import("defuddle/node"), import("linkedom")]);
    const { document } = parseHTML(await readText(input.file));
    for (const heading of document.querySelectorAll("h1")) markWords(heading);
    // The address is made up, so nothing relative can lead anywhere. "useAsync" off keeps the library from
    // asking another service for a page with no text, and a picture can carry its whole file as text.
    const page = await Defuddle(document, "https://page.invalid/", { markdown: true, useAsync: false, removeImages: true });
    const body = page.content.replaceAll(`## ${MARK}`, "# ").replaceAll(MARK, "").replace(MADE_UP_LINK, "$1").trim();
    if (!body) throw new ConverterFailed("this page has no article text");
    if (structureOf(body).headings["1"]) return tidy(body);
    const title = page.title.replaceAll(MARK, "").replace(/\s+/g, " ").trim() || input.title;
    return tidy(`# ${title}\n\n${body}`);
  },
};
