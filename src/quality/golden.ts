// The golden questions and the guard queries of a library: two files of one JSON object a line.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Catalog } from "../catalog.ts";
import type { Db } from "../db.ts";
import { EVAL_DIR } from "../paths.ts";
import type { Hit } from "../search.ts";

// Where a question came from. A line without the field was typed by hand.
export type Origin = "typed" | "search" | "proposed";
export type GoldenQuestion = { question: string; book: string; heading?: string; origin?: Origin };
export type GuardQuery = { query: string; shelf: string };

export const QUESTIONS_FILE = "questions.jsonl";
export const GUARD_QUERIES_FILE = "guard-queries.jsonl";

// A library without the file has no question yet.
function readJsonl<T>(dir: string, name: string): T[] {
  const file = resolve(dir, name);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

export function readGolden(dir: string = EVAL_DIR): GoldenQuestion[] {
  return readJsonl<GoldenQuestion>(dir, QUESTIONS_FILE);
}

export function readGuardQueries(dir: string = EVAL_DIR): GuardQuery[] {
  return readJsonl<GuardQuery>(dir, GUARD_QUERIES_FILE);
}

// One value for one set of rows in one order, so a stored result knows which questions it answered.
export function hashOf(rows: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

// A hit answers a question when it is from the expected source and, when the question names a heading,
// one heading of its path holds that text.
export function matchesGolden(hit: Pick<Hit, "book" | "headings">, golden: GoldenQuestion): boolean {
  if (hit.book !== golden.book) return false;
  if (!golden.heading) return true;
  const needle = golden.heading.toLowerCase();
  return hit.headings.some((heading) => heading.toLowerCase().includes(needle));
}

// Why a question or a proposal is not saved. The message is one line for whoever asked, and it holds no path,
// so it can be passed on as it is.
export class QuestionRefused extends Error {}

type QuestionInput = { question: string; book: string; heading?: string };

const ALREADY_THERE = "the library already has this question for this source.";

// The rules of a new question. The look for the same question is apart, because an approval treats it differently.
function checkQuestion(input: QuestionInput, catalog: Catalog): QuestionInput {
  const question = input.question.trim();
  if (question.length < 5 || question.length > 300) throw new QuestionRefused("the question needs 5 to 300 characters.");
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(question)) {
    throw new QuestionRefused("the question must be one line with no control character.");
  }
  if (!catalog.sources.some((source) => source.slug === input.book)) {
    throw new QuestionRefused("that source is not in the library.");
  }
  const heading = input.heading?.trim();
  if (heading && heading.length > 200) throw new QuestionRefused("the heading can have at most 200 characters.");
  return { question, book: input.book, ...(heading ? { heading } : {}) };
}

type Asked = { question: string; book: string };

function findSame<T extends Asked>(rows: T[], { question, book }: Asked): T | undefined {
  const wanted = question.trim().toLowerCase();
  return rows.find((row) => row.book === book && row.question.trim().toLowerCase() === wanted);
}

export function addGoldenQuestion(
  input: QuestionInput & { origin: Origin },
  catalog: Catalog,
  dir: string = EVAL_DIR,
): GoldenQuestion {
  const checked = checkQuestion(input, catalog);
  if (findSame(readGolden(dir), checked)) throw new QuestionRefused(ALREADY_THERE);
  // The order of these keys is the order in the line.
  const golden: GoldenQuestion = { ...checked, origin: input.origin };
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, QUESTIONS_FILE);
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const gap = before && !before.endsWith("\n") ? "\n" : "";
  // The file is only appended to, so the lines that the owner wrote stay byte for byte.
  appendFileSync(file, `${gap}${JSON.stringify(golden)}\n`);
  return golden;
}

// A question that an AI client proposed. It waits in the app database until the owner decides.
export type ProposalState = "proposed" | "approved" | "rejected";
export type Proposal = {
  id: number;
  at: string;
  clientName: string | null;
  question: string;
  book: string;
  heading: string | null;
  note: string | null;
  state: ProposalState;
};
export const MAX_WAITING_PROPOSALS = 100;

// The write lock is taken first, so what was read still holds when it is written, also with two processes.
function locked<T>(appDb: Db, work: () => T): T {
  appDb.exec("begin immediate");
  try {
    const result = work();
    appDb.exec("commit");
    return result;
  } catch (error) {
    if (appDb.isTransaction) appDb.exec("rollback");
    throw error;
  }
}

export function listProposals(appDb: Db, state?: ProposalState): Proposal[] {
  const rows = appDb
    .prepare(
      `select id, at, client_name as clientName, question, book, heading, note, state from proposed_questions
       where state = coalesce(?, state) order by id`,
    )
    .all(state ?? null) as unknown as Proposal[];
  return rows.map((row) => ({ ...row }));
}

// Only a row of the app database is written. The question file is read for the same question and never changed.
export function proposeQuestion(
  appDb: Db,
  input: QuestionInput & { note?: string; clientName?: string | null },
  catalog: Catalog,
  dir: string = EVAL_DIR,
): Proposal {
  const checked = checkQuestion(input, catalog);
  const note = input.note?.trim() || null;
  if (note && note.length > 300) throw new QuestionRefused("the note can have at most 300 characters.");
  if (findSame(readGolden(dir), checked)) throw new QuestionRefused(ALREADY_THERE);
  return locked(appDb, () => {
    const waiting = listProposals(appDb, "proposed");
    if (findSame(waiting, checked)) throw new QuestionRefused("this question already waits for the owner.");
    if (waiting.length >= MAX_WAITING_PROPOSALS) {
      throw new QuestionRefused(
        `${MAX_WAITING_PROPOSALS} proposals already wait. The owner has to approve or reject some first.`,
      );
    }
    const row = {
      at: new Date().toISOString(),
      clientName: input.clientName ?? null,
      question: checked.question,
      book: checked.book,
      heading: checked.heading ?? null,
      note,
    };
    const { lastInsertRowid } = appDb
      .prepare("insert into proposed_questions (at, client_name, question, book, heading, note) values (?, ?, ?, ?, ?, ?)")
      .run(row.at, row.clientName, row.question, row.book, row.heading, row.note);
    return { id: Number(lastInsertRowid), ...row, state: "proposed" };
  });
}

function waitingProposal(appDb: Db, id: number): Proposal {
  const proposal = listProposals(appDb, "proposed").find((candidate) => candidate.id === id);
  if (!proposal) throw new QuestionRefused(`no proposal with the number ${id} is waiting.`);
  return proposal;
}

function setState(appDb: Db, id: number, state: ProposalState): void {
  appDb.prepare("update proposed_questions set state = ? where id = ?").run(state, id);
}

export function approveProposal(appDb: Db, id: number, catalog: Catalog, dir: string = EVAL_DIR): GoldenQuestion {
  return locked(appDb, () => {
    const { question, book, heading } = waitingProposal(appDb, id);
    // The file is written before the row. After a failure in between, the line is found here and not written again.
    const golden =
      findSame(readGolden(dir), { question, book }) ??
      addGoldenQuestion({ question, book, heading: heading ?? undefined, origin: "proposed" }, catalog, dir);
    setState(appDb, id, "approved");
    return golden;
  });
}

export function rejectProposal(appDb: Db, id: number): void {
  locked(appDb, () => {
    waitingProposal(appDb, id);
    setState(appDb, id, "rejected");
  });
}
