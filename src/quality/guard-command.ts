// The guard from the terminal: what it found for one job, and its list rules replayed on two snapshots
// that were saved around an import of the past. Every line holds question texts, chunk ids and counts, and
// nothing of a passage.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { openAppDatabase } from "../db.ts";
import { DATA_SNAPSHOTS } from "../paths.ts";
import { isGuardFresh, readGuardResult } from "../pipeline/guard.ts";
import { liveStateNow } from "../pipeline/index.ts";
import { getJob, jobDir } from "../pipeline/jobs.ts";
import { sourceFilesSha256 } from "../pipeline/load.ts";
import { readAcceptances } from "../pipeline/promote.ts";
import { formatFindings, formatGuard, replaySnapshots, type GuardFinding } from "./guard.ts";
import type { SnapshotItem } from "./snapshot.ts";

const USAGE = "usage: node src/cli.ts guard <job id> | guard replay <before> <after> --shelf <shelf id>";

type Log = (line: string) => void;

function showJob(id: string, log: Log): void {
  const appDb = openAppDatabase();
  let slug: string;
  try {
    // Only the folder of a job that has a row is read.
    const job = getJob(appDb, id);
    if (!job) throw new Error(`there is no job "${id}"`);
    slug = job.slug;
  } finally {
    appDb.close();
  }
  const dir = jobDir(id);
  const result = readGuardResult(dir);
  if (!result) throw new Error(`job ${id} has no guard result yet. It gets one when its import reaches review.`);
  for (const line of formatGuard(result)) log(line);
  if (!isGuardFresh(result, liveStateNow(), sourceFilesSha256(slug, dir))) {
    log("this result is of an older state of the index, of the job or of the question files, so a promote measures again first");
  }
  for (const { note, at, keys } of readAcceptances(dir)) log(`accepted ${at}, ${keys.length} findings: ${note}`);
}

function readSnapshot(name: string): SnapshotItem[] {
  // The name becomes part of a path.
  if (!/^[\w.-]+$/.test(name)) throw new Error(`"${name}" is not the name of a snapshot`);
  const file = resolve(DATA_SNAPSHOTS, `${name}.json`);
  if (!existsSync(file)) throw new Error(`there is no snapshot "${name}". Save one with: node src/snapshot.ts save ${name}`);
  return JSON.parse(readFileSync(file, "utf8")) as SnapshotItem[];
}

// The counts of a replay, one line for each rule that found something.
export function formatReplay(
  findings: readonly GuardFinding[],
  names: { before: string; after: string; shelf: string; queries: number },
): string[] {
  const count = (level: string) => findings.filter((finding) => finding.level === level).length;
  const rules = new Map<string, number>();
  for (const { level, rule } of findings) rules.set(`${level} ${rule}`, (rules.get(`${level} ${rule}`) ?? 0) + 1);
  return [
    `replay of ${names.before} against ${names.after}, as an import into "${names.shelf}": ${names.queries} queries in both`,
    `guard: ${count("block")} blocks, ${count("warn")} warnings, ${count("note")} notes`,
    ...[...rules].map(([rule, n]) => `  ${rule}: ${n}`),
    ...formatFindings(findings),
  ];
}

function replay(beforeName: string, afterName: string, shelf: string, log: Log): void {
  const [before, after] = [readSnapshot(beforeName), readSnapshot(afterName)];
  const later = new Set(after.map((item) => JSON.stringify([item.shelf, item.query])));
  const queries = before.filter((item) => later.has(JSON.stringify([item.shelf, item.query]))).length;
  const findings = replaySnapshots(before, after, shelf);
  for (const line of formatReplay(findings, { before: beforeName, after: afterName, shelf, queries })) log(line);
}

export function guardCommand(args: string[], log: Log): void {
  let parsed: { values: { shelf?: string }; positionals: string[] };
  try {
    parsed = parseArgs({ args, options: { shelf: { type: "string" } }, allowPositionals: true });
  } catch {
    throw new Error(USAGE);
  }
  const { values, positionals } = parsed;
  if (positionals[0] === "replay" && positionals.length === 3 && values.shelf) {
    replay(positionals[1]!, positionals[2]!, values.shelf, log);
  } else if (positionals.length === 1 && positionals[0] !== "replay" && values.shelf === undefined) {
    showJob(positionals[0]!, log);
  } else {
    throw new Error(USAGE);
  }
}
