// The days and the words of the activity list, kept apart from the markup so they can be checked alone.
import type { ActivityEntry } from "../../../src/app/contract.ts";

export type Day = { key: string; label: string; entries: ActivityEntry[] };

const STATE_WORDS: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  interrupted: "Interrupted",
  review: "Waits for your review",
  done: "Done",
  failed: "Failed",
  canceled: "Canceled",
  discarded: "Discarded",
};

const BACKUP_WORDS: Record<string, string> = { automatic: "Automatic backup", migrate: "Made before a migrate" };

const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

// The entries come newest first and stay so. An entry with no time has a day of its own.
export function groupByDay(entries: ActivityEntry[], now: Date): Day[] {
  const today = dayKey(now);
  const yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const days = new Map<string, Day>();
  for (const entry of entries) {
    const at = new Date(entry.at);
    const known = !Number.isNaN(at.getTime());
    const key = known ? dayKey(at) : "unknown";
    let day = days.get(key);
    if (!day) {
      let label = "Date not known";
      if (key === today) label = "Today";
      else if (key === yesterday) label = "Yesterday";
      else if (known) label = at.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
      day = { key, label, entries: [] };
      days.set(key, day);
    }
    day.entries.push(entry);
  }
  return [...days.values()];
}

export function clockTime(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : at.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
}

// The server says the state of a job and the kind of a backup as one short code. The detail of an eval is
// already a sentence.
export function detailWords({ kind, detail }: ActivityEntry): string | null {
  if (detail === null) return null;
  if (kind === "import") return STATE_WORDS[detail] ?? detail;
  if (kind === "backup") return BACKUP_WORDS[detail] ?? detail;
  return detail;
}
