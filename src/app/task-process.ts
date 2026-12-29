// The child of runTask: it reads the input of one task, prints one JSON line with the answer and ends.
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { convertersFor, pickConverter } from "../convert/index.ts";
import { ConverterFailed, type SourceType } from "../convert/types.ts";
import { IntakeRefused } from "../guard/intake.ts";
import { detectType, inspectFile } from "../pipeline/detect.ts";
import { dryRun } from "../pipeline/dry-run.ts";
import { ApiFailure, isBug } from "./context.ts";
import type { SearchQuery } from "./library-search.ts";
import { endTree, type Inspected, type TaskAnswer, type TaskName } from "./tasks.ts";

// Every converter of the type with whether it runs here, and the one that an import would pick first.
async function converterViews(type: SourceType): Promise<Inspected["converters"]> {
  const picked = await pickConverter(type).then(
    ({ converter }) => converter.id,
    () => null,
  );
  const views = await Promise.all(
    convertersFor(type).map(async (converter) => {
      const availability = await converter.available();
      const { id, label, external } = converter;
      const reason = availability.ok ? null : availability.reason;
      return { id, label, external, isDefault: id === picked, available: availability.ok, reason };
    }),
  );
  return views.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

async function inspectUpload({ file, originName }: { file: string; originName: string }): Promise<Inspected> {
  let type: SourceType | null;
  let pdf: Inspected["pdf"] = null;
  let refused: string | null = null;
  try {
    const detected = await inspectFile(file, originName);
    type = detected.type;
    pdf = detected.pdf ?? null;
  } catch (error) {
    // A rule of the intake stops the file, or it is of no type that can be read: the screen says that beside
    // the file. Anything else is a failure of the look itself.
    type = detectType(await readFile(file));
    if (!(error instanceof IntakeRefused) && type !== null) throw error;
    refused = (error as Error).message;
  }
  return { type, pdf, refused, converters: type ? await converterViews(type) : [] };
}

const TASKS: Record<TaskName, (input: never) => Promise<unknown>> = {
  inspect: inspectUpload,
  "dry-run": dryRun,
  // Loaded only for a search, so the two tasks of a dropped file do not pay for the search modules.
  search: async (query: SearchQuery) => (await import("./library-search.ts")).searchLibrary(query),
};

async function answerTo(name: TaskName, input: string): Promise<TaskAnswer> {
  try {
    return { ok: true, value: await TASKS[name](JSON.parse(input) as never) };
  } catch (error) {
    const { message } = error as Error;
    const lines = error instanceof ConverterFailed ? error.lastLines : undefined;
    // The app answers a mistake in the code with 500 and a stop of the library with 409, also from here.
    const failure =
      error instanceof ApiFailure
        ? { status: error.status, code: error.code, ...(error.detail && { detail: error.detail }) }
        : isBug(error)
          ? { status: 500, code: "internal" }
          : undefined;
    return { ok: false, refused: error instanceof IntakeRefused, message, ...(lines && { lines }), ...(failure && { failure }) };
  }
}

async function main(name: TaskName): Promise<void> {
  const stdin = createInterface({ input: process.stdin });
  const input = await new Promise<string>((resolve) => stdin.once("line", resolve));
  // The end of standard input means that the app is gone, so nobody waits for the answer.
  stdin.once("close", () => {
    endTree(process.pid);
    process.exit(1);
  });
  const answer = await answerTo(name, input);
  process.stdout.write(`${JSON.stringify(answer)}\n`, () => process.exit(0));
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] as TaskName);
