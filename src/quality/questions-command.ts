// The `questions` command: the owner counts and adds golden questions, and decides on the ones that a client
// proposed.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { booksOf, readCatalog, type Catalog } from "../catalog.ts";
import { indexExists, openAppDatabase, openDatabase, type Db } from "../db.ts";
import { EVAL_DIR } from "../paths.ts";
import {
  addGoldenQuestion,
  approveProposal,
  listProposals,
  QUESTIONS_FILE,
  readGolden,
  rejectProposal,
  type Origin,
} from "./golden.ts";

const USAGE =
  'usage: questions [list] | add "<question>" --book <slug> [--heading <text>] | proposed | approve <id> | reject <id>';
const ORIGINS: Origin[] = ["typed", "search", "proposed"];

// The index is opened read only, so this command never changes it.
function catalogOfIndex(): Catalog {
  const db = indexExists() ? openDatabase({ readOnly: true }) : null;
  try {
    return readCatalog(db);
  } finally {
    db?.close();
  }
}

function withProposals<T>(work: (appDb: Db) => T): T {
  const appDb = openAppDatabase();
  try {
    return work(appDb);
  } finally {
    appDb.close();
  }
}

// A heading or a note can hold a line break or a control character, and one proposal stays one line.
const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");

function list(log: (line: string) => void): void {
  const catalog = catalogOfIndex();
  const questions = readGolden();
  for (const shelf of catalog.shelves) {
    const books = booksOf(catalog, shelf.id);
    log(`shelf ${shelf.id}: ${questions.filter((question) => books.includes(question.book)).length}`);
  }
  for (const origin of ORIGINS) {
    // A line without an origin was typed by hand.
    log(`origin ${origin}: ${questions.filter((question) => (question.origin ?? "typed") === origin).length}`);
  }
  log(`waiting proposals: ${withProposals((appDb) => listProposals(appDb, "proposed").length)}`);
}

function proposed(log: (line: string) => void): void {
  const waiting = withProposals((appDb) => listProposals(appDb, "proposed"));
  if (!waiting.length) log("no proposal is waiting.");
  for (const { id, book, question, heading, note } of waiting) {
    const parts = [id, book, question, heading && `heading: ${heading}`, note && `note: ${note}`];
    log(oneLine(parts.filter(Boolean).join(" | ")));
  }
}

function proposalId(text: string): number {
  if (!/^[1-9]\d*$/.test(text)) throw new Error('give the number of a proposal, as "questions proposed" shows it.');
  return Number(text);
}

function parse(args: string[]) {
  try {
    return parseArgs({ args, allowPositionals: true, options: { book: { type: "string" }, heading: { type: "string" } } });
  } catch {
    throw new Error(USAGE);
  }
}

function run(args: string[], log: (line: string) => void): void {
  const {
    values: { book, heading },
    positionals: [verb = "list", value, ...rest],
  } = parse(args);
  // A question without quotes arrives as many words.
  if (rest.length) throw new Error(USAGE);

  if (verb === "list" && value === undefined) return list(log);
  if (verb === "proposed" && value === undefined) return proposed(log);
  if (verb === "add" && value !== undefined && book !== undefined) {
    const golden = addGoldenQuestion({ question: value, book, heading, origin: "typed" }, catalogOfIndex());
    return log(`added for ${golden.book}: ${golden.question}`);
  }
  if (verb === "approve" && value !== undefined) {
    const id = proposalId(value);
    const catalog = catalogOfIndex();
    const golden = withProposals((appDb) => approveProposal(appDb, id, catalog));
    return log(`approved ${id}: the question file holds it for ${golden.book}.`);
  }
  if (verb === "reject" && value !== undefined) {
    const id = proposalId(value);
    withProposals((appDb) => rejectProposal(appDb, id));
    return log(`rejected ${id}.`);
  }
  throw new Error(USAGE);
}

// A stop is thrown as an error of one line, which the caller prints.
export async function questionsCommand(args: string[], log: (line: string) => void): Promise<void> {
  try {
    run(args, log);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const file = resolve(EVAL_DIR, QUESTIONS_FILE);
    throw new Error(`a line of ${file} is not JSON. Correct that line and run the command again.`);
  }
}
