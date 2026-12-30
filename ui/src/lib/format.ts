// Numbers, sizes, times and the short words of the shell, as a person reads them.
import type { LibrarySummary, StageName } from "../../../src/app/contract.ts";

export function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

export function plural(count: number, word: string): string {
  return `${formatNumber(count)} ${word}${count === 1 ? "" : "s"}`;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (unit < units.length - 1 && Math.round(value) >= 1024) {
    value /= 1024;
    unit++;
  }
  const tenths = Math.round(value * 10) / 10;
  return `${unit > 0 && tenths < 10 ? tenths.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatDuration(ms: number): string {
  if (ms > 0 && ms < 950) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) {
    const rest = seconds % 60;
    return rest ? `${Math.floor(seconds / 60)} min ${rest} s` : `${seconds / 60} min`;
  }
  const minutes = Math.round(seconds / 60);
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${minutes / 60} h`;
}

// "yesterday" is the day before on the calendar, not "between 24 and 48 hours ago".
export function formatRelative(iso: string, now: number): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return iso;
  const minutes = Math.floor((now - then.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const day = new Date(now);
  if (then.toDateString() === day.toDateString()) return `${plural(Math.floor(minutes / 60), "hour")} ago`;
  day.setDate(day.getDate() - 1);
  if (then.toDateString() === day.toDateString()) return "yesterday";
  return then.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

// Null when the total is not known. It rounds down, so "100%" means that all of it is done.
export function percentOf(done: number, total: number | null): number | null {
  if (total === null) return null;
  return total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0;
}

export function formatPercent(done: number, total: number | null): string {
  const percent = percentOf(done, total);
  return percent === null ? "" : `${percent}%`;
}

export function indexLine({ indexState, sources, chunks }: Pick<LibrarySummary, "indexState" | "sources" | "chunks">): string {
  if (indexState === "empty") return "No sources yet. Drop a file to add the first one.";
  if (indexState === "legacy") return "The library is from an older version. Run node src/cli.ts migrate to update it.";
  if (indexState === "newer") return "The library is from a newer version of the app. Update the app to use it.";
  return `${plural(sources, "source")}, ${plural(chunks, "chunk")}, index current`;
}

const STAGE_WORDS: Record<StageName, string> = {
  detect: "Detecting",
  convert: "Converting",
  chunk: "Chunking",
  embed: "Embedding",
  index: "Indexing",
  guard: "Checking",
};

export function stageWord(stage: StageName | null): string {
  return stage === null ? "Starting" : STAGE_WORDS[stage];
}

// The server writes some of its sentences for the command line, which start with a small letter there.
export function asSentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
