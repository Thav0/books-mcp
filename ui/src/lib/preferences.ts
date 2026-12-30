// The theme and the teaching hints of this browser. `ui/public/theme.js` reads the same two keys before the
// first paint.
export type Theme = "auto" | "light" | "dark";
export type Dataset = Record<string, string | undefined>;
export type Storage = { setItem(key: string, value: string): void; removeItem(key: string): void };

// A browser that refuses storage still shows the choice, until the tab is closed.
function keep(storage: Storage | null, key: string, value: string | null) {
  try {
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {}
}

export function themeOf(data: Dataset): Theme {
  return data.theme === "light" || data.theme === "dark" ? data.theme : "auto";
}

export function saveTheme(theme: Theme, data: Dataset, storage: Storage | null): void {
  if (theme === "auto") delete data.theme;
  else data.theme = theme;
  keep(storage, "books-mcp.theme", theme === "auto" ? null : theme);
}

export function saveLearn(on: boolean, data: Dataset, storage: Storage | null): void {
  if (on) delete data.learn;
  else data.learn = "off";
  keep(storage, "books-mcp.learn", on ? null : "off");
}
