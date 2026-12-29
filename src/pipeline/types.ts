// The words that the job store, the runner, the stages and the worker share.
import type { Shelf, Source } from "../catalog.ts";

export type StageName = "detect" | "convert" | "chunk" | "embed" | "index" | "guard";
export type Progress = { stage: StageName; done: number; total: number | null; unit: string; message?: string };
export type JobSettings = { converter?: string; allowDuplicate?: boolean }; // nothing reads allowDuplicate yet
export type JobState = "queued" | "running" | "interrupted" | "review" | "done" | "failed" | "canceled" | "discarded";

export type SourceFile = {
  source: Source; // the catalog row to be
  shelf: Omit<Shelf, "position"> | null; // set only when the shelf is not in the live catalog yet
  jobId: string | null; // null for a source made by the old scripts
  originName: string; // the name of the dropped file, kept as text and never used as a path
  originSha256: string;
  settings: JobSettings;
};

export type Job = {
  id: string;
  slug: string;
  shelfId: string;
  originName: string;
  inputPath: string;
  state: JobState;
  stage: StageName | null;
  error: string | null;
  source: Source;
  shelf: Omit<Shelf, "position"> | null;
  settings: JobSettings;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
};

export type StageContext = {
  job: Job;
  slug: string;
  input: string;
  settings: JobSettings;
  dir: string; // jobs/<job>/, the only folder where a stage writes its files
  report: (progress: Progress) => void;
  signal: AbortSignal;
};

export type Stage = {
  name: StageName;
  outputs: (ctx: StageContext) => string[];
  isDone?: (ctx: StageContext) => boolean | Promise<boolean>; // default: every output exists
  run: (ctx: StageContext) => Promise<void>;
};
