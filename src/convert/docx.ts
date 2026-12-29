// A Word document: mammoth reads it into HTML by the names of its styles, and turndown writes the Markdown.
import type TurndownService from "turndown";
import { available, tidy } from "./text.ts";
import { type Converter, ConverterFailed } from "./types.ts";

// The library knows the heading styles by itself, but not the one for the title of a document.
const STYLES = ["p[style-name='Title'] => h1:fresh"];

// The project has no browser types, so the little of a table row that is read is named here.
type Row = { children: ArrayLike<{ innerHTML: string }> };

function toMarkdown(html: string, Turndown: typeof TurndownService): string {
  const turndown = new Turndown({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", emDelimiter: "*" });
  turndown.addRule("noImages", { filter: "img", replacement: () => "" });
  // A link with no words held only a picture, and a "data:" address is the content of a file and not a place.
  turndown.addRule("wordsOnly", {
    filter: (node) =>
      node.nodeName === "A" && (!node.textContent?.trim() || /^data:/i.test(node.getAttribute("href") ?? "")),
    replacement: (content) => content,
  });
  // Without a rule of its own, every cell of a table lands on a line of its own. Each cell is converted
  // here, because turndown skips the rules for an element with no text, and an empty cell keeps its place.
  turndown.addRule("row", {
    filter: "tr",
    replacement: (_content, row) => {
      const cells = Array.from((row as unknown as Row).children, (cell) => turndown.turndown(cell.innerHTML).replace(/\s+/g, " "));
      return `\n${cells.join(" | ")}\n`;
    },
  });
  return turndown.turndown(html);
}

export const docxConverter: Converter = {
  id: "docx",
  label: "Word document, built in",
  types: ["docx"],
  external: false,
  available,
  convert: async (input) => {
    input.signal.throwIfAborted();
    // Both libraries are loaded here, so a command that converts no Word file does not wait for them.
    const [{ default: mammoth }, { default: Turndown }] = await Promise.all([import("mammoth"), import("turndown")]);
    let markdown: string;
    try {
      const { value } = await mammoth.convertToHtml({ path: input.file }, { styleMap: STYLES });
      markdown = toMarkdown(value, Turndown);
    } catch {
      // The message of the library can name the file, so it is not passed on.
      throw new ConverterFailed("this Word file cannot be read");
    }
    if (!markdown.trim()) throw new ConverterFailed("this Word file has no text");
    return tidy(markdown);
  },
};
