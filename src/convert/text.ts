// Markdown and plain text, and the three things that every built in converter of this folder shares.
import { readFile } from "node:fs/promises";
import type { Availability, Converter } from "./types.ts";

export const available = async (): Promise<Availability> => ({ ok: true, version: null });

// A byte order mark at the start of a text is not part of it. Left in, it sits before the first "#", and
// the first heading of the file is then read as plain text.
export async function readText(file: string): Promise<string> {
  const text = await readFile(file, "utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// What every converter promises: one line break at the end, and never three in a row.
export const tidy = (markdown: string): string => `${markdown.replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;

export const markdownConverter: Converter = {
  id: "markdown",
  label: "Markdown or plain text",
  types: ["markdown"],
  external: false,
  available,
  convert: async (input) => {
    input.signal.throwIfAborted();
    return tidy((await readText(input.file)).replaceAll("\r\n", "\n"));
  },
};
