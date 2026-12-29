// The types of the connect routes. The screen imports them, so this file holds types only.

export type CallRow = {
  id: number;
  at: string;
  clientName: string | null;
  clientVersion: string | null;
  tool: string;
  query: string | null;
  book: string | null;
  limit: number | null;
  hits: number;
  ms: number;
};

export type ClientCard = {
  id: string;
  name: string;
  configPath: { mac: string | null; windows: string | null };
  snippet: { format: "command" | "json" | "toml"; text: string };
  steps: string[];
  reloadsTools: "yes" | "no" | "varies" | "unknown"; // whether a running client sees a new shelf with no restart
  note: string | null;
};

export type ConnectInfo = {
  server: { name: string; command: string; args: string[]; env: Record<string, string> };
  tools: { name: string; description: string; chars: number }[];
  instructions: { text: string; chars: number; limit: number }; // the limit is 4096
  clients: ClientCard[];
  lastCall: CallRow | null;
  callsLastDay: number;
  callLog: boolean;
};

export type ConnectTest = { rows: { step: "start" | "tools" | "search"; ok: boolean; ms: number; detail: string }[] };
