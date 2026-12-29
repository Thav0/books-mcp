// The words that every converter shares. A converter turns one dropped file into one Markdown text.

// The kinds of file that an import reads. The content of a file decides its kind, never its name.
export type SourceType = "epub" | "pdf" | "docx" | "html" | "markdown" | "srt" | "vtt";

export type ConvertProgress = { done: number; total: number | null; unit: string; message?: string };

export type ConvertInput = {
  file: string; // the copy of the dropped file, inside the job folder
  type: SourceType;
  title: string; // the title of the source, for a format that carries none
  workDir: string; // the job folder: the only place where a converter may write, and it removes what it wrote
  signal: AbortSignal; // aborted when the job is cancelled, and a program that the converter started must stop then
  report: (progress: ConvertProgress) => void;
};

export type Availability = { ok: true; version: string | null } | { ok: false; reason: string };

export type Converter = {
  id: string; // kept in the catalog row of the source, so it never changes once sources exist
  label: string; // one line for a list, like "EPUB, built in"
  types: readonly SourceType[];
  external: boolean; // true when it runs a program that has to be installed on the machine
  available: () => Promise<Availability>;
  // The Markdown has "#" headings, a blank line between blocks and one line break at its end.
  convert: (input: ConvertInput) => Promise<string>;
};

// A failure that the owner can act on. The message is plain and names no path of the library, and the last
// lines are what the program printed before it stopped.
export class ConverterFailed extends Error {
  readonly lastLines: string[];
  constructor(message: string, lastLines: string[] = []) {
    super(message);
    this.name = "ConverterFailed";
    this.lastLines = lastLines;
  }
}
