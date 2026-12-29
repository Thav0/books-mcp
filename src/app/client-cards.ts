// The card of each client program: where it keeps its list of servers and the text that a person pastes there.
// This file only makes text. It reads and writes no file of any program.
import type { ClientCard, ConnectInfo } from "./contract/connect.ts";

type Server = ConnectInfo["server"];
// The JSON formats are named after the key that holds the servers. "typed" is mcpServers with the type of each
// server written out.
type Format = "command" | "toml" | "mcpServers" | "typed" | "context_servers";
type CardData = Omit<ClientCard, "snippet"> & { format: Format };

// The day on which the cards were read against the docs of each program.
const CHECKED = "2026-12-29";
const NOT_CHECKED = `This card was not checked against the docs of the program on ${CHECKED}, so its docs decide.`;
const fileSteps = (file = "the config file of this card") => [
  `Open ${file}, or make it.`,
  "Paste the text below. When the file already lists servers, add only the product-books entry.",
  "Start the program again.",
];

const CARDS: CardData[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    configPath: { mac: "~/.claude.json", windows: "%USERPROFILE%\\.claude.json" },
    format: "command",
    steps: ["Open a terminal.", "Paste the command below and run it.", "Start the program again."],
    reloadsTools: "yes",
    note: null,
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    configPath: {
      mac: "~/Library/Application Support/Claude/claude_desktop_config.json",
      windows: "%APPDATA%\\Claude\\claude_desktop_config.json",
    },
    format: "mcpServers",
    steps: fileSteps(),
    reloadsTools: "unknown",
    note: null,
  },
  {
    id: "cursor",
    name: "Cursor",
    configPath: { mac: "~/.cursor/mcp.json", windows: "%USERPROFILE%\\.cursor\\mcp.json" },
    format: "mcpServers",
    steps: fileSteps(),
    reloadsTools: "unknown",
    note: NOT_CHECKED,
  },
  {
    id: "vscode",
    name: "VS Code",
    configPath: { mac: ".mcp.json", windows: ".mcp.json" },
    format: "typed",
    steps: fileSteps(".mcp.json at the root of your workspace"),
    reloadsTools: "varies",
    note: `Read against the docs on ${CHECKED}. A setup made before that may still use .vscode/mcp.json with the key "servers".`,
  },
  {
    id: "codex",
    name: "Codex CLI and ChatGPT desktop",
    configPath: { mac: "~/.codex/config.toml", windows: "%USERPROFILE%\\.codex\\config.toml" },
    format: "toml",
    steps: fileSteps(),
    reloadsTools: "no",
    note: NOT_CHECKED,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    configPath: { mac: "~/.gemini/settings.json", windows: "%USERPROFILE%\\.gemini\\settings.json" },
    format: "mcpServers",
    steps: fileSteps(),
    reloadsTools: "unknown",
    note: null,
  },
  {
    id: "zed",
    name: "Zed",
    // Its docs name no path and say to open the file from the program.
    configPath: { mac: null, windows: null },
    format: "context_servers",
    steps: fileSteps('the settings file of Zed with its command "zed: open settings file"'),
    reloadsTools: "yes",
    note: null,
  },
  {
    id: "other",
    name: "Other client",
    configPath: { mac: null, windows: null },
    format: "mcpServers",
    steps: ["Find where the program keeps its list of servers.", "Paste the text below there.", "Start the program again."],
    reloadsTools: "unknown",
    note: null,
  },
];

// A shell splits a command at a space, so a word with any other character is quoted the way the shell of this
// machine reads it.
function shellWord(word: string): string {
  if (/^[\w@%+=:,./-]+$/.test(word)) return word;
  return process.platform === "win32" ? `"${word}"` : `'${word.replaceAll("'", "'\\''")}'`;
}

// An empty environment is left out of every text. A JSON string is also a TOML string, so a Windows path keeps
// its backslashes in both.
function snippetOf(format: Format, { name, command, args, env }: Server): ClientCard["snippet"] {
  const variables = Object.entries(env);
  if (format === "command") {
    // The options come before the name, and the transport after the variables, as in the example of the docs.
    const flags = variables.flatMap(([key, value]) => ["--env", shellWord(`${key}=${value}`)]);
    const words = ["claude mcp add --scope user", ...flags, `--transport stdio ${name} --`, ...[command, ...args].map(shellWord)];
    return { format, text: words.join(" ") };
  }
  if (format === "toml") {
    const lines = [
      `[mcp_servers.${name}]`,
      `command = ${JSON.stringify(command)}`,
      `args = [${args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
    ];
    if (variables.length) {
      lines.push("", `[mcp_servers.${name}.env]`);
      lines.push(...variables.map(([key, value]) => `${key} = ${JSON.stringify(value)}`));
    }
    return { format, text: lines.join("\n") };
  }
  const entry = { ...(format === "typed" ? { type: "stdio" } : {}), command, args, ...(variables.length ? { env } : {}) };
  const key = format === "typed" ? "mcpServers" : format;
  return { format: "json", text: JSON.stringify({ [key]: { [name]: entry } }, null, 2) };
}

export function clientCards(server: Server): ClientCard[] {
  return CARDS.map(({ format, ...card }) => ({ ...card, snippet: snippetOf(format, server) }));
}
