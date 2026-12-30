// Every job, the newest state of each one, and the way to add files.
import type { JobState, JobView } from "../../../src/app/contract.ts";
import { Card, Empty, Icon, Page, Progress, Query, Time } from "../kit/index.tsx";
import { percentOf, stageWord } from "../lib/format.ts";
import { href, useApi, useJob } from "../state.ts";
import { AddFiles, DropBand, StateBadge } from "./parts.tsx";
import { countText, newest, waitsText } from "./words.ts";

const ENDED: Partial<Record<JobState, string>> = {
  review: "All stages done",
  done: "All stages done",
  failed: "Stopped",
  interrupted: "Stopped",
  canceled: "Stopped",
  discarded: "Removed",
};

function stageOf({ state, stage }: JobView): string {
  if (state === "review" || state === "done") return "Finished";
  if (state === "discarded") return "None";
  return stage === null ? "Not started" : stageWord(stage);
}

// The only part of the list that reads the live job, so a progress event redraws this cell and nothing else.
function ProgressCell({ row }: { row: JobView }) {
  const job = newest(row, useJob(row.id));
  if (job.state === "queued") return <span>{waitsText(job)}</span>;
  if (job.state !== "running") return <span className="muted">{ENDED[job.state]}</span>;
  if (!job.progress) return <span>Starting</span>;
  return (
    <div className="imports-progress">
      <Progress label={`Progress of ${job.title}`} value={percentOf(job.progress.done, job.progress.total) ?? undefined} />
      <span className="small muted">{countText(job.progress)}</span>
    </div>
  );
}

function Jobs({ jobs }: { jobs: JobView[] }) {
  return (
    <>
      <div className="banner">
        <Icon name="info" />
        <span>Imports run one at a time, to keep the memory low.</span>
      </div>
      <Card flush>
        <div className="table-scroll">
          <table className="table" aria-label="All imports">
            <thead>
              <tr>
                <th>Title</th>
                <th>Shelf</th>
                <th>State</th>
                <th>Stage</th>
                <th>Progress</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.id}>
                  <td>
                    <a className="strong" href={href("imports", [job.id])}>
                      {job.title}
                    </a>
                    <div className="small muted imports-wrap">{job.originName}</div>
                  </td>
                  <td>{job.shelfId}</td>
                  <td>
                    <StateBadge job={job} />
                  </td>
                  <td>{stageOf(job)}</td>
                  <td>
                    <ProgressCell row={job} />
                  </td>
                  <td>
                    <Time iso={job.updatedAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}

export function JobList() {
  const jobs = useApi<JobView[]>("/api/jobs");
  return (
    <Page title="Imports" hint="An import turns a file into passages that a search can find." actions={<AddFiles />}>
      <Query query={jobs}>
        {(list) =>
          list.length ? (
            <Jobs jobs={list} />
          ) : (
            <Empty title="No imports yet">
              <DropBand />
            </Empty>
          )
        }
      </Query>
    </Page>
  );
}
