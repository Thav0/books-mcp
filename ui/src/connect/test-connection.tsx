// The check that starts the search server as an AI tool would, with one row for each of its three steps.
import { useMutation } from "@tanstack/react-query";
import type { ConnectTest } from "../../../src/app/contract.ts";
import { Badge, Button, Card, Failed, toast } from "../kit/index.tsx";
import { api, refresh } from "../state.ts";
import { milliseconds } from "./words.ts";

const STEPS = [
  { step: "start", name: "Start the server" },
  { step: "tools", name: "List the tools" },
  { step: "search", name: "Run one search" },
] as const;

export function TestConnection() {
  const test = useMutation({
    mutationFn: () => api.post<ConnectTest>("/api/connect/test"),
    onSuccess: (data) => {
      const passed = data.rows.every((row) => row.ok);
      toast(passed ? "The connection test passed." : "The connection test failed.", passed ? "ok" : "crit");
      // The test may add a call to the log.
      void refresh("/api/connect");
    },
    onError: (error) => toast(error.message, "crit"),
  });

  return (
    <Card title="Connection test">
      <div className="col">
        <div>The test starts the search server as an AI tool would, lists its tools and runs one search.</div>
        <div>
          <Button variant="primary" icon="play" busy={test.isPending} onClick={() => test.mutate()}>
            Test the connection
          </Button>
        </div>
        {test.isError ? <Failed error={test.error} /> : null}
        {test.isPending || test.data ? (
          <ul className="connect-test" aria-label="Results of the connection test" aria-live="polite">
            {STEPS.map(({ step, name }) => {
              const row = test.data?.rows.find((one) => one.step === step);
              return (
                <li key={step}>
                  <span className="strong">{name}</span>
                  {test.isPending ? (
                    <Badge tone="idle" icon="wait">
                      Waiting
                    </Badge>
                  ) : row ? (
                    <Badge tone={row.ok ? "ok" : "crit"}>{row.ok ? "Passed" : "Failed"}</Badge>
                  ) : (
                    <Badge tone="idle">Not run</Badge>
                  )}
                  <span className="connect-test-ms">{row ? milliseconds(row.ms) : ""}</span>
                  <span className="connect-test-detail muted">{row?.detail}</span>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </Card>
  );
}
