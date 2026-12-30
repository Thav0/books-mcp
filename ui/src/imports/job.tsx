// One job: its head, the panel that its state asks for, and its stages. The panel follows the answer of the
// API, which the events ask for again at every change of state, because the guard and the errors live there.
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, type ReactNode } from "react";
import type { JobDetail, JobView } from "../../../src/app/contract.ts";
import { Button, Card, Code, Failed, Icon, Page, Query, toast } from "../kit/index.tsx";
import { api, href, refresh, useApi, useJob } from "../state.ts";
import { GuardPanel } from "./guard.tsx";
import { ConfirmButton, StateBadge, type Change, type JobChange } from "./parts.tsx";
import { Timeline, WorkerLog } from "./timeline.tsx";
import { newest } from "./words.ts";

const HINT = "An import turns a file into passages that a search can find. Each stage saves its own output, so a stopped import can go on.";

const back = <a href={href("imports")}>Back to all imports</a>;

function LiveBadge({ job }: { job: JobDetail }) {
  return <StateBadge job={newest(job, useJob(job.id))} />;
}

function Done({ job, focus }: { job: JobDetail; focus: boolean }) {
  const search = useRef<HTMLAnchorElement>(null);
  // After Promote the button is gone, so the focus goes to the next step.
  useEffect(() => {
    if (focus) search.current?.focus();
  }, [focus]);
  if (!job.isLive) {
    return (
      <Card>
        <p>This import is done, but its source is not live now.</p>
      </Card>
    );
  }
  return (
    <Card>
      <div className="col gap-16">
        <h2 className="imports-wrap">
          {job.title} is live on the {job.shelfId} shelf. AI tools find it on their next search.
        </h2>
        <div className="row">
          <a ref={search} className="btn btn-primary" href={href("search", [], { shelf: job.shelfId, book: job.slug })}>
            <Icon name="search" />
            Try it in Search
          </a>
          <a className="btn" href={href("item", [job.slug])}>
            Open the source
          </a>
        </div>
      </div>
    </Card>
  );
}

// A job that stopped: the reason, and the two ways out.
function Stopped({ job, change, children }: { job: JobDetail; change: JobChange; children: ReactNode }) {
  const running = change.isPending ? change.variables.path : null;
  return (
    <div className="col gap-16">
      <div className="banner" data-tone={job.state === "failed" ? "crit" : "warn"} role="alert">
        <Icon name={job.state === "failed" ? "fail" : "warn"} />
        <strong className="imports-wrap">{children}</strong>
      </div>
      {job.errorLines.length ? (
        <details>
          <summary>Error detail</summary>
          <Code label="Error detail" text={job.errorLines.join("\n")} wrap />
        </details>
      ) : null}
      <div className="row">
        <Button
          variant="primary"
          icon="undo"
          busy={running === "resume"}
          disabled={change.isPending}
          onClick={() => change.mutate({ path: "resume", done: "The import goes on." })}
        >
          {job.state === "failed" ? "Try again" : "Resume"}
        </Button>
        <ConfirmButton
          label="Discard"
          question="Discard this import? Its staged files are removed."
          yes="Yes, discard it"
          busy={running === "discard"}
          disabled={change.isPending}
          onYes={() => change.mutate({ path: "discard", done: "The import was discarded." })}
        />
      </div>
      {change.error ? <Failed error={change.error} /> : null}
    </div>
  );
}

function Stages({ job }: { job: JobDetail }) {
  return (
    <div className="col gap-16">
      <Timeline job={job} />
      <WorkerLog job={job} />
    </div>
  );
}

function Job({ job }: { job: JobDetail }) {
  const change = useMutation({
    mutationFn: ({ path, body }: Change) => api.post<JobView>(`/api/jobs/${encodeURIComponent(job.id)}/${path}`, body),
    onSuccess: (_, { done }) => toast(done, "ok"),
    // After a refusal too: a refused promote can mean that the guard ran again, and its new result must show.
    onSettled: () => refresh("/api/jobs"),
  });
  const { state } = job;
  const active = state === "queued" || state === "running";
  return (
    <Page title={job.title} hint={HINT}>
      {back}
      <div className="row imports-head">
        <LiveBadge job={job} />
        <span>
          Slug: <span className="mono">{job.slug}</span>
        </span>
        <span>Shelf: {job.shelfId}</span>
        <span className="imports-wrap">File: {job.originName}</span>
      </div>
      {state === "review" ? <GuardPanel job={job} change={change} /> : null}
      {state === "done" ? <Done job={job} focus={change.variables?.path === "promote"} /> : null}
      {state === "failed" ? (
        <Stopped job={job} change={change}>
          {job.error ?? "The import failed."}
        </Stopped>
      ) : null}
      {state === "interrupted" ? (
        <Stopped job={job} change={change}>
          This import was cut off before it finished. Nothing of it is live.
        </Stopped>
      ) : null}
      {state === "canceled" ? (
        <Stopped job={job} change={change}>
          This import was canceled. Nothing of it is live.
        </Stopped>
      ) : null}
      {state === "discarded" ? (
        <Card>
          <p>This import was discarded, and nothing of it is live. {back}</p>
        </Card>
      ) : null}
      {active ? (
        <Card title="Stages">
          <div className="col gap-16">
            <Stages job={job} />
            <p>You can close this window. The import keeps running.</p>
            <div className="row">
              <ConfirmButton
                label="Cancel"
                question="Cancel this import? You can resume it later."
                yes="Yes, cancel it"
                busy={change.isPending}
                disabled={change.isPending}
                onYes={() => change.mutate({ path: "cancel", done: "The import was canceled." })}
              />
            </div>
            {change.error ? <Failed error={change.error} /> : null}
          </div>
        </Card>
      ) : (
        <details className="card imports-fold" open={state !== "review" && state !== "done" && state !== "discarded"}>
          <summary>Stages and log</summary>
          <div className="card-body">
            <Stages job={job} />
          </div>
        </details>
      )}
    </Page>
  );
}

export function JobPage({ id }: { id: string }) {
  const query = useApi<JobDetail>(`/api/jobs/${encodeURIComponent(id)}`);
  if (query.data) return <Job job={query.data} />;
  return (
    <Page title="Import">
      <Query query={query}>{() => null}</Query>
      {back}
    </Page>
  );
}
