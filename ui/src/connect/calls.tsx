// The last calls of the AI tools, and the button that forgets them.
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import type { CallRow } from "../../../src/app/contract.ts";
import { Button, Card, Icon, Query, Time, toast } from "../kit/index.tsx";
import { formatNumber } from "../lib/format.ts";
import { api, href, refresh, useApi } from "../state.ts";
import { programName } from "./words.ts";

export function Calls({ callLog }: { callLog: boolean }) {
  const calls = useApi<CallRow[]>("/api/connect/calls?limit=50");
  const [asking, setAsking] = useState(false);
  const clear = useMutation({
    mutationFn: () => api.del<void>("/api/connect/calls"),
    onSuccess: async () => {
      setAsking(false);
      toast("The call log was cleared.", "ok");
      await refresh("/api/connect");
    },
    onError: (error) => toast(error.message, "crit"),
  });
  const recorded = (calls.data?.length ?? 0) > 0;

  return (
    <Card
      flush
      title="Recent calls"
      actions={
        recorded && !asking ? (
          <Button small variant="danger" onClick={() => setAsking(true)}>
            Clear the log
          </Button>
        ) : undefined
      }
    >
      <p className="connect-note">
        {callLog ? (
          "The call log stays on this computer."
        ) : (
          <>
            The call log is switched off. <a href={href("settings", ["privacy"])}>Change it in Settings</a>.
          </>
        )}
      </p>
      {asking ? (
        <div className="banner connect-confirm" data-tone="crit">
          <Icon name="warn" />
          <div className="col grow">
            <div>This deletes every recorded call. It cannot be undone.</div>
            <div className="row">
              <Button small variant="danger" busy={clear.isPending} onClick={() => clear.mutate()}>
                Clear the log
              </Button>
              <Button small autoFocus onClick={() => setAsking(false)}>
                Keep it
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      <Query query={calls}>
        {(data) =>
          data.length === 0 ? (
            <p className="connect-note muted">No call is recorded yet. A search of an AI tool shows here.</p>
          ) : (
            <div className="table-scroll">
              <table className="table" aria-label="Recent calls of AI tools">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Program</th>
                    <th>Tool</th>
                    <th>Query</th>
                    <th>Source</th>
                    <th className="num">Results</th>
                    <th className="num">Milliseconds</th>
                  </tr>
                </thead>
                <tbody>
                  {data.map((call) => (
                    <tr key={call.id}>
                      <td className="connect-nowrap">
                        <Time iso={call.at} />
                      </td>
                      <td>
                        {programName(call)} {call.clientVersion ? <span className="muted small">{call.clientVersion}</span> : null}
                      </td>
                      <td className="mono">{call.tool}</td>
                      <td className="connect-query">{call.query}</td>
                      <td className="mono">{call.book ?? (call.tool.startsWith("search_") ? "Whole shelf" : "")}</td>
                      <td className="num">{formatNumber(call.hits)}</td>
                      <td className="num">{formatNumber(Math.round(call.ms))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Query>
    </Card>
  );
}
