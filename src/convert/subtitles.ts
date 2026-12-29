// SRT and WebVTT subtitles. A WebVTT text becomes an SRT text first, so both give the same Markdown.
import { srtToMarkdown } from "../ingest/srt-to-md.ts";
import { available, readText, tidy } from "./text.ts";
import type { Converter } from "./types.ts";

// A WebVTT time may leave the hours out, and its milliseconds follow a dot.
const TIME = String.raw`(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})`;
// Whatever follows the end time is a setting of the cue, like its place on the screen.
const TIME_LINE = new RegExp(String.raw`^\s*${TIME}[ \t]+-->[ \t]+${TIME}`);
const NOT_A_CUE = /^(NOTE|STYLE|REGION)(\s|$)/;
const ENTITY = /&(amp|lt|gt|nbsp);/g;
const CHARACTERS: Record<string, string> = { amp: "&", lt: "<", gt: ">", nbsp: " " };

const srtTime = (hours = "00", minutes = "", seconds = "", millis = ""): string => `${hours}:${minutes}:${seconds},${millis}`;

// "lessThan" is what stands for "&lt;". The converter below needs another character there than "<".
export function vttToSrt(text: string, lessThan = "<"): string {
  const cues: string[] = [];
  // Only an empty line ends a block: some files have a line with one space inside a cue.
  for (const block of text.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    if (NOT_A_CUE.test(block)) continue;
    const lines = block.split("\n");
    // A cue may have a name on the line before its times. The header block has no time line at all.
    const at = lines.findIndex((line) => TIME_LINE.test(line));
    if (at === -1) continue;
    const times = TIME_LINE.exec(lines[at]!)!;
    const words = lines
      .slice(at + 1)
      // Tags go before the entities are read, so a "<" that the cue spells out stays.
      .map((line) => line.replace(/<[^>]*>/g, ""))
      .map((line) => line.replace(ENTITY, (_, name: string) => (name === "lt" ? lessThan : CHARACTERS[name]!)).trim())
      .filter(Boolean);
    if (words.length === 0) continue;
    const range = `${srtTime(times[1], times[2], times[3], times[4])} --> ${srtTime(times[5], times[6], times[7], times[8])}`;
    cues.push(`${cues.length + 1}\n${range}\n${words.join("\n")}\n`);
  }
  return cues.join("\n");
}

export const srtConverter: Converter = {
  id: "srt",
  label: "SRT subtitles",
  types: ["srt"],
  external: false,
  available,
  convert: async (input) => {
    input.signal.throwIfAborted();
    return tidy(srtToMarkdown(await readText(input.file), input.title));
  },
};

// srtToMarkdown removes all that sits between "<" and ">", so a "<" that is part of the words waits as a
// private character until it is done.
const HELD = "\uE000";

export const vttConverter: Converter = {
  id: "vtt",
  label: "WebVTT subtitles",
  types: ["vtt"],
  external: false,
  available,
  convert: async (input) => {
    input.signal.throwIfAborted();
    const srt = vttToSrt(await readText(input.file), HELD);
    return tidy(srtToMarkdown(srt, input.title).replaceAll(HELD, "<"));
  },
};
