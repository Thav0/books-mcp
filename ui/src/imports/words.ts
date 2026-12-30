// The words and the small rules that the three pages of the imports share. Nothing here draws.
import type { DryRunRunView, JobProgress, JobState, JobView, QualityReportView, ShelfView, StageName, UploadView } from "../../../src/app/contract.ts";
import type { IconName, Tone } from "../kit/index.tsx";
import { formatNumber, plural } from "../lib/format.ts";

export const STATES: Record<JobState, { tone: Tone; word: string; icon?: IconName }> = {
  queued: { tone: "idle", icon: "wait", word: "Waits" },
  running: { tone: "run", word: "Running" },
  interrupted: { tone: "warn", word: "Interrupted" },
  review: { tone: "info", icon: "lock", word: "Waits for review" },
  done: { tone: "ok", word: "Done" },
  failed: { tone: "crit", word: "Failed" },
  canceled: { tone: "idle", icon: "close", word: "Canceled" },
  discarded: { tone: "idle", icon: "close", word: "Discarded" },
};

export const STAGES: Record<StageName, { name: string; hint: string }> = {
  detect: { name: "Detect", hint: "Finds out what kind of file this is and whether it has text." },
  convert: { name: "Convert", hint: "Turns the file into plain text with headings." },
  chunk: { name: "Chunk", hint: "Cuts the text into short passages that a search can return one by one." },
  embed: { name: "Embed", hint: "Turns each passage into numbers that stand for its meaning. This is the slow stage." },
  index: { name: "Index", hint: "Makes the passages searchable, in a staged copy that no AI tool reads." },
  guard: { name: "Guard", hint: "Runs saved questions to see that what you find today does not get worse." },
};

// The event can be newer than the last answer, or older when a command line changed the job.
export function newest<T extends JobView>(asked: T, live: JobView | undefined): T {
  if (!live || live.updatedAt < asked.updatedAt) return asked;
  const { state, stage, stages, progress, error, queuePosition } = live;
  return { ...asked, state, stage, stages, progress, error, queuePosition };
}

export function waitsText({ queuePosition }: JobView): string {
  return queuePosition ? `Waits, place ${queuePosition} in the line` : "Waits to start";
}

export function countText({ done, total, unit }: JobProgress): string {
  return total === null ? `${formatNumber(done)} ${unit}` : `${formatNumber(done)} of ${formatNumber(total)} ${unit}`;
}

const TYPES: Record<string, string> = {
  epub: "EPUB book",
  pdf: "PDF",
  docx: "Word document",
  html: "HTML page",
  markdown: "Markdown text",
  srt: "SRT subtitles",
  vtt: "VTT subtitles",
};

export function fileKind({ type, pdf }: Pick<UploadView, "type" | "pdf">): string {
  if (pdf) return `PDF, ${plural(pdf.pages, "page")}, ${formatNumber(pdf.pagesWithText)} of them with text`;
  return type === null ? "Unknown type" : (TYPES[type] ?? type);
}

// The rule that the server has for a slug. A new shelf id gets the same one, because it names a search tool.
function idProblem(value: string): string | null {
  if (!value) return "This field is required.";
  if (!/^[a-z0-9-]+$/.test(value)) return "Use only lowercase letters, digits and hyphens.";
  return value.length > 100 ? `Use at most 100 characters. This one has ${value.length}.` : null;
}

// A slug that is on the chosen shelf is allowed: that import replaces the text of the source.
export function slugProblem(slug: string, shelfId: string, shelves: ShelfView[]): string | null {
  if (slug === "original") return 'The name "original" is taken by the copy of the dropped file.';
  const other = shelves.find((shelf) => shelf.id !== shelfId && shelf.sources.some((source) => source.slug === slug));
  return idProblem(slug) ?? (other ? `A source with this slug is on the ${other.id} shelf. Choose that shelf or another slug.` : null);
}

export function newShelfProblem(id: string, shelves: ShelfView[]): string | null {
  return idProblem(id) ?? (shelves.some((shelf) => shelf.id === id) ? "This shelf is in the library already. Choose it in the list." : null);
}

export type Note = { tone: Tone; text: string };

export function reportNotes({ tiny, oversized, frontMatter, duplicates }: QualityReportView): Note[] {
  const notes: Note[] = [];
  if (tiny.count) notes.push({ tone: "warn", text: `Tiny chunks, under ${formatNumber(tiny.limit)} tokens: ${formatNumber(tiny.count)}.` });
  if (oversized.count) notes.push({ tone: "warn", text: `Oversized chunks, over ${formatNumber(oversized.limit)} tokens: ${formatNumber(oversized.count)}.` });
  if (frontMatter.count) notes.push({ tone: "info", text: `Front matter was found: ${frontMatter.headings.join(", ")}.` });
  if (duplicates.chunks) notes.push({ tone: "warn", text: `Chunks that repeat another chunk: ${formatNumber(duplicates.chunks)}.` });
  return notes;
}

const FLAGS = {
  instruction: ["reads like instructions to an AI tool", "read like instructions to an AI tool"],
  base64: ["holds long encoded text (base64)", "hold long encoded text (base64)"],
  secret: ["looks like it holds a key or a password", "look like they hold a key or a password"],
};

export function dryRunNotes({ report, removed, flags }: DryRunRunView): Note[] {
  const notes = reportNotes(report);
  const gone: [number, string][] = [
    [removed.zeroWidth + removed.bidi + removed.control, "hidden character"],
    [removed.remoteImages, "remote image"],
    [removed.htmlComments, "comment"],
  ];
  for (const [count, what] of gone) {
    if (count) notes.push({ tone: "info", text: `Removed from the text: ${plural(count, what)}.` });
  }
  for (const { kind, count } of flags) {
    if (count) notes.push({ tone: "warn", text: `${plural(count, "line")} ${FLAGS[kind][count === 1 ? 0 : 1]}. The guard shows this again.` });
  }
  return notes;
}

const keys = new WeakMap<File, number>();
let lastKey = 0;

// A file has no id of its own, so two files with one name are told apart by the order they were seen in.
export function fileKey(file: File): number {
  let key = keys.get(file);
  if (key === undefined) keys.set(file, (key = ++lastKey));
  return key;
}
