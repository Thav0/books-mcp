// The two parts of a job page that move while it runs. Only they read the live job and its log, so a progress
// event redraws nothing else.
import type { JobDetail, JobStageView, JobView } from "../../../src/app/contract.ts";
import { Code, Icon, Progress, type IconName } from "../kit/index.tsx";
import { formatBytes, formatDuration, formatPercent, percentOf } from "../lib/format.ts";
import { useJob, useJobLog } from "../state.ts";
import { countText, newest, STAGES, waitsText } from "./words.ts";

function look(status: JobStageView["status"], running: boolean): { state: string; word: string; icon: IconName } {
  if (status === "done") return { state: "done", word: "Done", icon: "check" };
  if (status === "failed") return { state: "fail", word: "Failed", icon: "fail" };
  if (status === "skipped") return { state: "wait", word: "Skipped", icon: "flat" };
  if (status === "waiting") return { state: "wait", word: "Waiting", icon: "wait" };
  return running ? { state: "run", word: "Running", icon: "run" } : { state: "wait", word: "Stopped here", icon: "wait" };
}

function Stage({ stage, job }: { stage: JobStageView; job: JobView }) {
  const { state, word, icon } = look(stage.status, job.state === "running");
  const { name, hint } = STAGES[stage.name];
  const progress = state === "run" && job.progress?.stage === stage.name ? job.progress : null;
  return (
    <li className="stage" data-state={state}>
      <span className="stage-icon">
        <Icon name={icon} />
      </span>
      <div className="stage-line">
        <span className="stage-name">{name}</span>
        <span className="stage-meta">{word}</span>
      </div>
      <p className="hint">{hint}</p>
      {progress ? (
        <div className="stage-live">
          <div className="stage-big">
            <span className="stage-count">{countText(progress)}</span>
            <span className="stage-pct">{formatPercent(progress.done, progress.total)}</span>
          </div>
          <Progress label={`${name} progress`} value={percentOf(progress.done, progress.total) ?? undefined} />
          <div className="stage-facts">
            <div>
              <span>Time so far</span>
              <strong>{formatDuration(progress.elapsedMs)}</strong>
            </div>
            <div>
              <span>Time left</span>
              <strong>{progress.etaMs === null ? "Not known yet" : `About ${formatDuration(progress.etaMs)}`}</strong>
            </div>
          </div>
          {progress.message ? <p className="stage-meta imports-wrap">{progress.message}</p> : null}
        </div>
      ) : null}
    </li>
  );
}

export function Timeline({ job }: { job: JobDetail }) {
  const now = newest(job, useJob(job.id));
  const memory = now.state === "running" ? (now.progress?.rssBytes ?? null) : null;
  return (
    <>
      {now.state === "queued" ? <p className="strong">{waitsText(now)}. Imports run one at a time, to keep the memory low.</p> : null}
      <ol className="imports-stages" aria-label="The stages of this import">
        {now.stages.map((stage) => (
          <Stage key={stage.name} stage={stage} job={now} />
        ))}
      </ol>
      {memory === null ? null : <p className="small muted">The worker uses {formatBytes(memory)} of memory.</p>}
    </>
  );
}

export function WorkerLog({ job }: { job: JobDetail }) {
  const streamed = useJobLog(job.id);
  const lines = streamed.length ? streamed : job.log;
  return (
    <div className="col">
      <h3>Log</h3>
      {lines.length ? (
        <Code label="Last lines of the log" text={lines.slice(-6).join("\n")} wrap />
      ) : (
        <p className="small muted">
          {job.state === "queued" || job.state === "running" ? "The worker has not written a line yet." : "No log line is kept for this job."}
        </p>
      )}
      {lines.length > 6 ? (
        <details>
          <summary>All {lines.length} lines</summary>
          <Code label="All lines of the log" text={lines.join("\n")} wrap />
        </details>
      ) : null}
    </div>
  );
}
