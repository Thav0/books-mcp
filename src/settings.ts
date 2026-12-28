// The choices of the owner of a library, in <library>/settings.json. A person may edit the file by hand while
// a server runs, so it is read again when it changes, and nothing in it can stop a search.
import { readFileSync, statSync } from "node:fs";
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
