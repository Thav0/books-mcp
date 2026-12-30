// The quality page: does the library still find the right passages, and did the last change make it better
// or worse? The tab is part of the address, and "Run the eval" is the action of the whole page.
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { EvalStarted, RunSummary } from "../../../src/app/contract.ts";
import { Button, Failed, Icon, Page, Tabs, toast } from "../kit/index.tsx";
import { api, go, useApi, useEval, type Route } from "../state.ts";
import { Experiments } from "./experiments.tsx";
import { Golden } from "./golden.tsx";
import { Guard } from "./guard.tsx";
import { Misses } from "./misses.tsx";
import { Scoreboard } from "./scoreboard.tsx";
import "./quality.css";

type TabId = "scoreboard" | "misses" | "golden" | "guard" | "experiments";

const TABS: { id: TabId; label: string }[] = [
  { id: "scoreboard", label: "Scoreboard" },
  { id: "misses", label: "Misses" },
  { id: "golden", label: "Golden set" },
  { id: "guard", label: "Guard" },
  { id: "experiments", label: "Experiments" },
];

// Each term of a tab is said in plain words once, here.
const HINTS: Record<TabId, string> = {
  scoreboard:
    "An eval asks the library every golden question, a question with a known answer, and counts how often the right passage comes back. Found in the first five is also called recall@5, and MRR@5 is a score from 0 to 1 that is higher when the right passage comes earlier. Hybrid search compares meaning and words, vector search compares meaning only, and the baseline is the run that you pinned to compare with.",
  misses: "A miss is a golden question whose right passage is not among the first five results.",
  golden:
    "The golden set is your list of questions with known answers. An eval counts a question when its source is in the library.",
  guard:
    "The guard keeps saved searches whose results must stay the same when a source is added. A snapshot is a saved copy of their results, and a comparison of two snapshots shows what moved.",
  experiments:
    "Change one thing, measure, then decide. An experiment runs on a copy of the index. A chunk is a small passage that a search returns, a token is a piece of a word, and to embed a chunk is to turn it into numbers that compare by meaning.",
};

function useRunEval() {
  const state = useEval();
  const start = useMutation({
    mutationFn: () => api.post<EvalStarted>("/api/evals"),
    onError: (error) => toast(error.message, "crit"),
  });
  // The toast is for a run that was seen here, not for the last event of an earlier one.
  const seen = useRef(false);
  useEffect(() => {
    if (state?.state === "running") seen.current = true;
    else if (state?.state === "done" && seen.current) {
      seen.current = false;
      toast("The eval is done.", "ok");
    }
  }, [state]);
  const run = () => {
    seen.current = true;
    start.mutate();
  };
  return { state, busy: start.isPending || state?.state === "running", run };
}

export default function QualityView({ route }: { route: Route }) {
  const tab = TABS.find((item) => item.id === route.path[0])?.id ?? "scoreboard";
  const runs = useApi<RunSummary[]>("/api/evals");
  const evaluation = useRunEval();
  const button = (
    <Button variant="primary" icon="play" busy={evaluation.busy} onClick={evaluation.run}>
      Run the eval
    </Button>
  );
  // With no run the empty state holds the button, so the page does not show it twice.
  const empty = tab === "scoreboard" && runs.data?.length === 0;
  return (
    <Page title="Quality" hint={HINTS[tab]} actions={empty ? undefined : button}>
      <div className="quality-page">
        <Tabs label="Quality sections" items={TABS} value={tab} onChange={(id) => go("quality", [id])} />
        {evaluation.state?.state === "running" && (
          <div className="banner" role="status">
            <Icon name="run" />
            <span>The eval runs. It asks every golden question twice, so it takes a while.</span>
          </div>
        )}
        {evaluation.state?.state === "failed" && !evaluation.busy && (
          <Failed error={new Error(evaluation.state.message ?? "The eval stopped with no message.")} retry={evaluation.run} />
        )}
        {tab === "scoreboard" && <Scoreboard runButton={button} />}
        {tab === "misses" && <Misses mode={route.query.mode === "vector" ? "vector" : "hybrid"} />}
        {tab === "golden" && <Golden />}
        {tab === "guard" && <Guard />}
        {tab === "experiments" && <Experiments />}
      </div>
    </Page>
  );
}
