// One card for each program that can use the library, with the paths of the chosen system.
import { useState } from "react";
import type { AppInfo, ClientCard } from "../../../src/app/contract.ts";
import { Card, Code, Seg } from "../kit/index.tsx";
import { useApi } from "../state.ts";
import { noPathSentence, RELOAD_WORDS } from "./words.ts";

type System = "mac" | "windows";

const SYSTEM_WORDS: Record<System, string> = { mac: "macOS", windows: "Windows" };
const SNIPPET_WORDS: Record<ClientCard["snippet"]["format"], string> = {
  command: "A command to run",
  json: "JSON to paste",
  toml: "TOML to paste",
};

export function Clients({ clients }: { clients: ClientCard[] }) {
  const app = useApi<AppInfo>("/api/app");
  const [choice, setChoice] = useState<System | null>(null);
  const here: System = app.data?.platform === "win32" ? "windows" : "mac";
  const system = choice ?? here;
  return (
    <section className="connect-section" aria-labelledby="connect-clients">
      <div className="row">
        <h2 id="connect-clients" className="connect-heading grow">
          Connect an AI tool
        </h2>
        <Seg<System>
          label="Operating system"
          items={[
            { id: "mac", label: SYSTEM_WORDS.mac },
            { id: "windows", label: SYSTEM_WORDS.windows },
          ]}
          value={system}
          onChange={setChoice}
        />
      </div>
      {app.data && system !== here ? (
        <div className="help">The paths inside each text are those of this computer.</div>
      ) : null}
      <div className="grid-2">
        {clients.map((client) => (
          <Program key={client.id} client={client} system={system} />
        ))}
      </div>
    </section>
  );
}

function Program({ client, system }: { client: ClientCard; system: System }) {
  const file = client.configPath[system];
  return (
    <Card title={client.name}>
      <div className="col">
        {file ? (
          <div className="small">
            Config file: <span className="mono">{file}</span>
          </div>
        ) : (
          <div className="small">{noPathSentence(client.configPath, system)}</div>
        )}
        <ol className="connect-steps">
          {client.steps.map((step, at) => (
            <li key={at}>{step}</li>
          ))}
        </ol>
        <Code label={SNIPPET_WORDS[client.snippet.format]} text={client.snippet.text} wrap />
        <div className="help">{RELOAD_WORDS[client.reloadsTools]}</div>
        {client.note ? <div className="help">{client.note}</div> : null}
      </div>
    </Card>
  );
}
