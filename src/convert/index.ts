// The converters that an import knows, and the pick of one for a file.
import { docxConverter } from "./docx.ts";
import { epubConverter } from "./epub.ts";
import { markerConverter, pandocConverter } from "./external.ts";
import { htmlConverter } from "./html.ts";
import { liteparseConverter, pdfInspectorConverter } from "./pdf.ts";
import { srtConverter, vttConverter } from "./subtitles.ts";
import { markdownConverter } from "./text.ts";
import { type Converter, ConverterFailed, type SourceType } from "./types.ts";

// The order matters: the first converter of a type that is built in and works is its default.
export const CONVERTERS: readonly Converter[] = [
  epubConverter,
  pandocConverter,
  liteparseConverter,
  pdfInspectorConverter,
  markerConverter,
  docxConverter,
  htmlConverter,
  markdownConverter,
  srtConverter,
  vttConverter,
];

const KINDS: Record<SourceType, string> = {
  epub: "an EPUB",
  pdf: "a PDF",
  docx: "a Word document",
  html: "a web page",
  markdown: "a Markdown text",
  srt: "SRT subtitles",
  vtt: "VTT subtitles",
};

export function convertersFor(type: SourceType): Converter[] {
  return CONVERTERS.filter((converter) => converter.types.includes(type));
}

export function converterById(id: string): Converter | undefined {
  return CONVERTERS.find((converter) => converter.id === id);
}

// An external program is used only when the owner names it, so a default never depends on what is installed.
export async function pickConverter(type: SourceType, wanted?: string): Promise<{ converter: Converter; version: string | null }> {
  if (wanted !== undefined) {
    const converter = converterById(wanted);
    if (!converter?.types.includes(type)) {
      const ids = convertersFor(type).map((other) => other.id).join(", ");
      throw new Error(`there is no converter "${wanted}" for ${KINDS[type]}. The converters for it are: ${ids}`);
    }
    const availability = await converter.available();
    if (!availability.ok) throw new ConverterFailed(availability.reason);
    return { converter, version: availability.version };
  }
  const reasons: string[] = [];
  for (const converter of convertersFor(type).filter((other) => !other.external)) {
    const availability = await converter.available();
    if (availability.ok) return { converter, version: availability.version };
    reasons.push(availability.reason);
  }
  throw new ConverterFailed(reasons[0] ?? `no built in converter reads ${KINDS[type]}`);
}
