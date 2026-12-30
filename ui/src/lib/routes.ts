// The addresses of the screen: #/<view>/<path...>?<query>. Every part and every value is escaped, so a slug or
// a question with "/", "?" or "#" in it comes back as it was.
export type ViewName = "library" | "imports" | "item" | "search" | "quality" | "connect" | "activity" | "settings";
export type Route = { view: ViewName; path: string[]; query: Record<string, string> };

const VIEWS: readonly string[] = ["library", "imports", "item", "search", "quality", "connect", "activity", "settings"];

// An address typed by hand can hold a broken escape, which is then read as it stands.
function unescapePart(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function parseRoute(hash: string): Route {
  const address = hash.startsWith("#/") ? hash.slice(2) : "";
  const at = address.indexOf("?");
  const [view = "", ...path] = (at < 0 ? address : address.slice(0, at)).split("/");
  if (!VIEWS.includes(view)) return { view: "library", path: [], query: {} };
  const query: Record<string, string> = {};
  for (const pair of at < 0 ? [] : address.slice(at + 1).split("&")) {
    if (!pair) continue;
    const equals = pair.indexOf("=");
    if (equals < 0) query[unescapePart(pair)] = "";
    else query[unescapePart(pair.slice(0, equals))] = unescapePart(pair.slice(equals + 1));
  }
  return { view: view as ViewName, path: path.filter(Boolean).map(unescapePart), query };
}

export function formatRoute(view: ViewName, path: string[] = [], query: Record<string, string> = {}): string {
  const parts = [view, ...path.map((part) => encodeURIComponent(part))].join("/");
  const pairs = Object.entries(query).map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  return `#/${parts}${pairs.length ? `?${pairs.join("&")}` : ""}`;
}

// What counts as another page. A tab or a query belongs to the same page, so it does not move the focus.
export function pageOf({ view, path }: Route): string {
  return view === "item" || view === "imports" ? `${view}/${path[0] ?? ""}` : view;
}
