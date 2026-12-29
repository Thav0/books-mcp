// The choices of the owner of a library, in <library>/settings.json. A person may edit the file by hand while
// a server runs, so it is read again when it changes, and nothing in it can stop a search.
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { LIBRARY } from "./paths.ts";

export type Settings = { wrapPassages: boolean; callLog: boolean; proposeQuestions: boolean };

const SETTINGS_PATH = resolve(LIBRARY, "settings.json");
const DEFAULTS: Settings = { wrapPassages: true, callLog: true, proposeQuestions: false };

let cached: { mtimeMs: number; settings: Settings } | null = null;

function parse(text: string): Settings {
  const raw = JSON.parse(text) as Record<string, unknown> | null;
  const flag = (key: keyof Settings): boolean => {
    const value = raw?.[key];
    return typeof value === "boolean" ? value : DEFAULTS[key];
  };
  return { wrapPassages: flag("wrapPassages"), callLog: flag("callLog"), proposeQuestions: flag("proposeQuestions") };
}

export function readSettings(): Settings {
  try {
    const { mtimeMs } = statSync(SETTINGS_PATH);
    if (cached?.mtimeMs !== mtimeMs) cached = { mtimeMs, settings: parse(readFileSync(SETTINGS_PATH, "utf8")) };
    return cached.settings;
  } catch {
    // No file, or one that cannot be read or parsed.
    return DEFAULTS;
  }
}

// What the file holds now. A file that cannot be read as an object is left alone, because writing over it would
// lose what a person typed.
function storedSettings(): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(SETTINGS_PATH, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  } catch {}
  throw new Error("settings.json is not a JSON object, so it was not changed. Fix or delete the file, then try again.");
}

// It keeps every key it does not know, because a person or a newer version may have written it. The rename puts
// the whole file in place at once, so a running server never reads half of it.
export function writeSettings(change: Partial<Settings>): Settings {
  const next = { ...storedSettings(), ...change };
  const temporary = `${SETTINGS_PATH}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(temporary, SETTINGS_PATH);
  cached = null;
  return readSettings();
}
