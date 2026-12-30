import type { UseMutationResult } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { JobView } from "../../../src/app/contract.ts";
import { Badge, Button, Icon } from "../kit/index.tsx";
import { dropFiles } from "../state.ts";
import { STATES } from "./words.ts";

// One change of a job. The page of the job holds it, so a refusal and a running button survive a new panel.
export type Change = { path: "cancel" | "resume" | "discard" | "promote"; body?: unknown; done: string };
export type JobChange = UseMutationResult<JobView, Error, Change>;

export function StateBadge({ job }: { job: JobView }) {
  const { tone, icon, word } = job.state === "done" && job.isLive ? { tone: "ok" as const, icon: undefined, word: "Live" } : STATES[job.state];
  return (
    <Badge tone={tone} icon={icon}>
      {word}
    </Badge>
  );
}

export function AddFiles() {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          dropFiles([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
      <Button variant="primary" icon="plus" onClick={() => input.current?.click()}>
        Add files
      </Button>
    </>
  );
}

export function DropBand() {
  return (
    <div className="drop imports-drop">
      <div className="drop-title">
        <Icon name="drop" />
        Drop a file anywhere in this window, or pick one.
      </div>
      <AddFiles />
    </div>
  );
}

type ConfirmProps = { label: string; question: string; yes: string; busy: boolean; disabled: boolean; onYes(): void };

// A change that cannot be taken back asks first, in the page. The focus goes to the safe answer and comes back.
export function ConfirmButton({ label, question, yes, busy, disabled, onYes }: ConfirmProps) {
  const [step, setStep] = useState<"closed" | "asked" | "kept">("closed");
  if (step !== "asked") {
    return (
      <Button variant="danger" busy={busy} disabled={disabled} autoFocus={step === "kept"} onClick={() => setStep("asked")}>
        {label}
      </Button>
    );
  }
  return (
    <div className="row imports-confirm" role="group" aria-label={question} onKeyDown={(event) => event.key === "Escape" && setStep("kept")}>
      <span className="strong">{question}</span>
      <Button
        variant="danger"
        onClick={() => {
          setStep("closed");
          onYes();
        }}
      >
        {yes}
      </Button>
      <Button autoFocus onClick={() => setStep("kept")}>
        No, keep it
      </Button>
    </div>
  );
}
