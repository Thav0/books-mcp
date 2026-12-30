// What can turn a file into text. The server may take seconds to answer, so only this section waits for it.
import type { ConvertersResponse } from "../../../src/app/contract.ts";
import { Badge, Card, Query } from "../kit/index.tsx";
import { useApi } from "../state.ts";

function Ready({ available, version, reason }: { available: boolean; version: string | null; reason: string | null }) {
  return (
    <div className="settings-state">
      <Badge tone={available ? "ok" : "idle"}>{available ? "Ready" : "Not available"}</Badge>
      {available && version ? <span className="small muted">{version}</span> : null}
      {!available && reason ? <span className="small muted">{reason}</span> : null}
    </div>
  );
}

export function ConvertersSection() {
  const query = useApi<ConvertersResponse>("/api/converters");
  return (
    <Query query={query}>
      {({ converters, tools }) => (
        <>
          <Card flush title="Converters">
            <div className="table-scroll">
              <table className="table" aria-label="Converters">
                <thead>
                  <tr>
                    <th>Converter</th>
                    <th>File types</th>
                    <th>Kind</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {converters.map((converter) => (
                    <tr key={converter.id}>
                      <td className="strong">{converter.label}</td>
                      <td>{converter.types.join(", ")}</td>
                      <td>{converter.external ? "outside program" : "built in"}</td>
                      <td>
                        <Ready available={converter.available} version={converter.version} reason={converter.reason} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <Card flush title="Outside programs">
            <div className="table-scroll">
              <table className="table" aria-label="Outside programs">
                <thead>
                  <tr>
                    <th>Program</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {tools.map((tool) => (
                    <tr key={tool.name}>
                      <td className="strong">{tool.name}</td>
                      <td>
                        <Ready available={tool.installed} version={tool.version} reason={tool.reason} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </Query>
  );
}
