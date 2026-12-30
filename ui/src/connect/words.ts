// The sentences of the Connect page that depend on what the server answered.
import type { CallRow, ClientCard } from "../../../src/app/contract.ts";
import { formatNumber, plural } from "../lib/format.ts";

export const RELOAD_WORDS: Record<ClientCard["reloadsTools"], string> = {
  yes: "It sees a new shelf with no restart.",
  no: "Restart it after you add a shelf.",
  varies: "Some versions need a restart after a new shelf.",
  unknown: "It is not known whether it sees a new shelf without a restart.",
};

// The search tools are named "search_...", and any other tool is counted apart, so neither count is wrong.
export function toolsSentence(tools: { name: string }[]): string {
  const search = tools.filter((tool) => tool.name.startsWith("search_")).length;
  const other = tools.length - search;
  const offers = `The server offers ${plural(search, "search tool")}`;
  return other ? `${offers} and ${plural(other, "other tool")}.` : `${offers}.`;
}

// Said in place of the path. A program with no path on either system still runs there: the server names no file
// for it, so "no version" would be false.
export function noPathSentence(configPath: ClientCard["configPath"], system: "mac" | "windows"): string {
  if (configPath.mac === null && configPath.windows === null) return "This program has no fixed config file path. The steps say where to paste.";
  return `This program has no version for ${system === "mac" ? "macOS" : "Windows"}.`;
}

export function programName(call: CallRow): string {
  return call.clientName ?? "a program that gave no name";
}

export function milliseconds(ms: number): string {
  return `${formatNumber(Math.round(ms))} ms`;
}
