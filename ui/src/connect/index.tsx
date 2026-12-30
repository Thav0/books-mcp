// How an AI tool reaches the library, a check that it works, and what the tool sees.
import type { ConnectInfo } from "../../../src/app/contract.ts";
import { Card, Code, Meter, Page, Query, Time } from "../kit/index.tsx";
import { plural } from "../lib/format.ts";
import { useApi, type Route } from "../state.ts";
import { Calls } from "./calls.tsx";
import { Clients } from "./clients.tsx";
import { TestConnection } from "./test-connection.tsx";
import { milliseconds, programName, toolsSentence } from "./words.ts";
import "./connect.css";

export default function ConnectView(_: { route: Route }) {
  const info = useApi<ConnectInfo>("/api/connect");
  return (
    <Page title="Connect" hint="An AI tool reaches your library through a small server that it starts on this computer.">
      <Query query={info}>{(data) => <Connect info={data} />}</Query>
    </Page>
  );
}

function Connect({ info }: { info: ConnectInfo }) {
  const call = info.lastCall;
  const { server } = info;
  return (
    <>
      <Card>
        <div className="col">
          <div className="strong">{toolsSentence(info.tools)}</div>
          <div>
            {call ? (
              <>
                Last call <Time iso={call.at} /> from {programName(call)}: <span className="mono">{call.tool}</span>,{" "}
                {plural(call.hits, "result")}, {milliseconds(call.ms)}.
              </>
            ) : info.callLog ? (
              "No AI tool has called yet."
            ) : (
              "The call log is switched off, so no call is recorded."
            )}
          </div>
          <div className="small muted">{plural(info.callsLastDay, "call")} in the last day.</div>
        </div>
      </Card>
      <TestConnection />
      <Clients clients={info.clients} />
      <Card title="The server itself">
        <div className="col">
          <div>For a program that has no card here, give it this command, its arguments and its environment.</div>
          <Code
            label="The server, as JSON"
            text={JSON.stringify({ command: server.command, args: server.args, env: server.env }, null, 2)}
            wrap
          />
        </div>
      </Card>
      <Card title="Tools as an AI tool sees them">
        <ul className="connect-tools">
          {info.tools.map((tool) => (
            <li key={tool.name}>
              <div className="row">
                <span className="mono strong grow">{tool.name}</span>
                <span className="help">{plural(tool.chars, "character")}</span>
              </div>
              <div className="connect-text">{tool.description}</div>
            </li>
          ))}
        </ul>
      </Card>
      <Card title="Instructions of the server">
        <div className="col">
          <Meter label="Length of the instructions" value={info.instructions.chars} max={info.instructions.limit} unit="characters" />
          <details>
            <summary>Read the instructions</summary>
            <div className="connect-text">{info.instructions.text}</div>
          </details>
        </div>
      </Card>
      <Calls callLog={info.callLog} />
    </>
  );
}
