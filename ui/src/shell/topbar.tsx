// The right end of the top bar: the job that runs, the teaching hints and the theme. The title of a screen
// is drawn by its `Page`, not here.
import { useState } from "react";
import type { JobView, LibrarySummary } from "../../../src/app/contract.ts";
import { Icon, Progress, Seg, Switch } from "../kit/index.tsx";
import { percentOf, plural, stageWord } from "../lib/format.ts";
import { saveTheme, themeOf, type Theme } from "../lib/preferences.ts";
import { browserStorage, href, setLearn, useActiveJob, useApi, useLearn } from "../state.ts";

function RunningJob({ job }: { job: JobView }) {
  const progress = job.progress?.stage === job.stage ? job.progress : null;
  const percent = progress ? percentOf(progress.done, progress.total) : null;
  const stage = stageWord(job.stage);
  return (
    <a
      className="jobchip"
      href={href("imports", [job.id])}
      aria-label={`Importing ${job.title}: ${stage}${percent === null ? "" : `, ${percent} percent`}`}
    >
      <Icon name="run" />
      <span className="strong truncate shell-chip-title">{job.title}</span>
      <span>{stage}</span>
      {percent !== null && <span className="num">{percent}%</span>}
      <Progress label="Progress of the running import" value={percent ?? undefined} max={100} />
    </a>
  );
}

function JobChip() {
  const job = useActiveJob();
  const waiting = useApi<LibrarySummary>("/api/library").data?.jobsInReview ?? 0;
  const jobs = useApi<JobView[]>(!job && waiting > 0 ? "/api/jobs" : null).data;
  if (job) return <RunningJob job={job} />;
  if (waiting === 0) return null;
  const only = waiting === 1 ? jobs?.find((one) => one.state === "review") : undefined;
  return (
    <a className="jobchip" data-tone="review" href={href("imports", only ? [only.id] : [])}>
      <Icon name="warn" />
      <span>
        {plural(waiting, "import")} {waiting === 1 ? "waits" : "wait"} for review
      </span>
    </a>
  );
}

const THEMES: { id: Theme; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

export function Topbar() {
  const learn = useLearn();
  const [theme, setTheme] = useState(() => themeOf(document.documentElement.dataset));
  return (
    <header className="topbar">
      <div className="shell-tools">
        <JobChip />
        <span className="learn-switch" title="Show or hide the teaching hints">
          <Switch label="Learn" checked={learn} onChange={setLearn} />
        </span>
        <Seg
          label="Theme"
          items={THEMES}
          value={theme}
          onChange={(next) => {
            saveTheme(next, document.documentElement.dataset, browserStorage());
            setTheme(next);
          }}
        />
      </div>
    </header>
  );
}
