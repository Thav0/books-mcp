// Managing the golden questions: adding one, the proposals that wait for the owner, and the command.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { Catalog } from "../src/catalog.ts";
import { buildFixtureLibrary, makeTempLibrary } from "./fixtures/library.ts";

// The command reads the library that the variable names, so it is set before src/ is loaded.
const fixture = await makeTempLibrary();
after(fixture.remove);
await buildFixtureLibrary(fixture.dir);
process.env.BOOKS_MCP_HOME = fixture.dir;
const { readSeed } = await import("../src/catalog.ts");
const { openAppDatabase } = await import("../src/db.ts");
const golden = await import("../src/quality/golden.ts");
const { questionsCommand } = await import("../src/quality/questions-command.ts");
const { addGoldenQuestion, approveProposal, listProposals, proposeQuestion, readGolden, rejectProposal } = golden;

const CATALOG: Catalog = {
  shelves: [],
  sources: ["tide-atlas", "kiln-notes"].map((slug) => ({
    slug,
    shelfId: "product",
    title: slug,
    shortTitle: slug,
    kind: "book",
    localOnly: false,
    licenceNote: null,
  })),
};

// A library of its own for one case, with no eval folder and no app database yet.
async function workspace(t: TestContext) {
  const library = await makeTempLibrary();
  const dir = join(library.dir, "eval");
  const file = join(dir, "questions.jsonl");
  let appDb: ReturnType<typeof openAppDatabase> | null = null;
  t.after(async () => {
    appDb?.close();
    await library.remove();
  });
  return {
    dir,
    file,
    text: () => (existsSync(file) ? readFileSync(file, "utf8") : ""),
    write(text: string) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, text);
    },
    db: () => (appDb ??= openAppDatabase(join(library.dir, "db", "app.sqlite"))),
  };
}

const refused = (message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof golden.QuestionRefused, `${error}`);
  assert.match(error.message, message);
  assert.doesNotMatch(error.message, /[\n/\\]/);
  return true;
};

test("a question is appended as one line, and the bytes that were there stay", async (t) => {
  const { dir, file, text, write } = await workspace(t);
  assert.equal(existsSync(dir), false);
  const added = addGoldenQuestion({ question: "  How deep is the harbour?  ", book: "tide-atlas", origin: "typed" }, CATALOG, dir);
  assert.deepEqual(added, { question: "How deep is the harbour?", book: "tide-atlas", origin: "typed" });
  assert.equal(text(), '{"question":"How deep is the harbour?","book":"tide-atlas","origin":"typed"}\n');

  // Written by hand, with its own order and spaces, and no line end.
  const before = '{ "book": "tide-atlas",  "question": "Written by hand?" }';
  write(before);
  const input = { question: "Which chart shows the bar?", book: "tide-atlas", heading: " Charts ", origin: "search" } as const;
  addGoldenQuestion(input, CATALOG, dir);
  const second = '{"question":"Which chart shows the bar?","book":"tide-atlas","heading":"Charts","origin":"search"}\n';
  assert.equal(readFileSync(file, "utf8"), `${before}\n${second}`);

  // With a line end, no empty line is added.
  addGoldenQuestion({ question: "Who lights the lamp?", book: "kiln-notes", heading: "  ", origin: "typed" }, CATALOG, dir);
  const third = '{"question":"Who lights the lamp?","book":"kiln-notes","origin":"typed"}\n';
  assert.equal(text(), `${before}\n${second}${third}`);
});

test("a question that is refused leaves the file as it was", async (t) => {
  const { dir, text, write } = await workspace(t);
  const before = '{"question":"How deep is the harbour?","book":"tide-atlas"}\n';
  write(before);
  const add = (question: string, book = "tide-atlas", heading?: string) => () =>
    addGoldenQuestion({ question, book, heading, origin: "typed" }, CATALOG, dir);

  assert.throws(add("    why?    "), refused(/5 to 300 characters/));
  assert.throws(add("q".repeat(301)), refused(/5 to 300 characters/));
  assert.throws(add("Two lines\nof a question?"), refused(/one line/));
  assert.throws(add("A bell \u0007 in a question?"), refused(/one line/));
  assert.throws(add("A separator \u2028 in a question?"), refused(/one line/));
  // It says nothing about the sources that the library does hold.
  assert.throws(add("Which buoy is red?", "coral-atlas"), (error: Error) => {
    assert.doesNotMatch(error.message, /tide-atlas|kiln-notes/);
    return refused(/not in the library/)(error);
  });
  assert.throws(add("Which buoy is red?", "tide-atlas", "h".repeat(201)), refused(/at most 200 characters/));
  assert.throws(add("  how deep IS the harbour?  "), refused(/already has this question/));
  assert.equal(text(), before);

  // The limits themselves pass, and so does the same question for another source.
  add("q".repeat(5))();
  add("z".repeat(300))();
  add("Which buoy is red?", "tide-atlas", "h".repeat(200))();
  add("How deep is the harbour?", "kiln-notes")();
  assert.equal(readGolden(dir).length, 5);
});

test("a line without an origin reads back without one, and a read writes nothing", async (t) => {
  const { dir, text, write } = await workspace(t);
  const before = '{"question":"How deep is the harbour?","book":"tide-atlas"}';
  write(before);
  assert.deepEqual(readGolden(dir), [{ question: "How deep is the harbour?", book: "tide-atlas" }]);
  assert.equal(text(), before);
});

test("a proposal waits, and only an approval writes its line", async (t) => {
  const { dir, file, text, db } = await workspace(t);
  const first = proposeQuestion(
    db(),
    { question: " When does the ebb start? ", book: "tide-atlas", note: " Asked twice ", clientName: "reader" },
    CATALOG,
    dir,
  );
  assert.equal(first.question, "When does the ebb start?");
  assert.equal(first.note, "Asked twice");
  assert.equal(first.clientName, "reader");
  assert.equal(first.heading, null);
  assert.equal(first.state, "proposed");
  assert.deepEqual(listProposals(db()), [first]);
  assert.equal(existsSync(file), false);

  const added = approveProposal(db(), first.id, CATALOG, dir);
  assert.deepEqual(added, { question: "When does the ebb start?", book: "tide-atlas", origin: "proposed" });
  const line = '{"question":"When does the ebb start?","book":"tide-atlas","origin":"proposed"}\n';
  assert.equal(text(), line);
  assert.deepEqual(listProposals(db(), "approved"), [{ ...first, state: "approved" }]);
  assert.deepEqual(listProposals(db(), "proposed"), []);
  assert.throws(() => approveProposal(db(), first.id, CATALOG, dir), refused(/is waiting/));
  assert.throws(() => rejectProposal(db(), first.id), refused(/is waiting/));

  const second = proposeQuestion(db(), { question: "Which buoy marks the bar?", book: "tide-atlas", heading: "Buoys" }, CATALOG, dir);
  assert.equal(second.heading, "Buoys");
  assert.equal(second.clientName, null);
  rejectProposal(db(), second.id);
  assert.deepEqual(listProposals(db(), "rejected"), [{ ...second, state: "rejected" }]);
  assert.throws(() => approveProposal(db(), second.id, CATALOG, dir), refused(/is waiting/));
  assert.throws(() => rejectProposal(db(), second.id), refused(/is waiting/));
  assert.throws(() => rejectProposal(db(), 999), refused(/no proposal with the number 999/));

  // The question file is part of what a proposal is checked against.
  const again = () => proposeQuestion(db(), { question: "WHEN does the ebb start?", book: "tide-atlas" }, CATALOG, dir);
  assert.throws(again, refused(/already has this question/));
  assert.equal(text(), line);
});

test("a proposal is checked as a question is, and no more than 100 wait", async (t) => {
  const { dir, file, db } = await workspace(t);
  const propose = (question: string, more: { book?: string; heading?: string; note?: string } = {}) =>
    proposeQuestion(db(), { question, book: "tide-atlas", ...more }, CATALOG, dir);

  assert.throws(() => propose("why?"), refused(/5 to 300 characters/));
  assert.throws(() => propose("Two\nlines of it?"), refused(/one line/));
  assert.throws(() => propose("Which buoy is red?", { book: "coral-atlas" }), refused(/not in the library/));
  assert.throws(() => propose("Which buoy is red?", { heading: "h".repeat(201) }), refused(/at most 200 characters/));
  assert.throws(() => propose("Which buoy is red?", { note: "n".repeat(301) }), refused(/at most 300 characters/));
  assert.deepEqual(listProposals(db()), []);

  const first = propose("Question number 1?", { note: "n".repeat(300) });
  assert.throws(() => propose("  QUESTION number 1?  "), refused(/already waits/));
  propose("Question number 1?", { book: "kiln-notes" });
  for (let i = 3; i <= golden.MAX_WAITING_PROPOSALS; i++) propose(`Question number ${i}?`);
  assert.equal(golden.MAX_WAITING_PROPOSALS, 100);
  assert.throws(() => propose("One question too many?"), refused(/^100 proposals already wait/));
  assert.equal(listProposals(db()).length, 100);

  // A place is free again as soon as the owner decides on one.
  rejectProposal(db(), first.id);
  propose("One question too many?");
  assert.equal(listProposals(db(), "proposed").length, 100);
  assert.equal(existsSync(file), false);
});

test("an approval that stopped after the file was written ends with one line", async (t) => {
  const { dir, text, write, db } = await workspace(t);
  const byHand = proposeQuestion(db(), { question: "When does the ebb start?", book: "tide-atlas" }, CATALOG, dir);
  const line = '{"question":" when does the EBB start? ","book":"tide-atlas","origin":"proposed"}\n';
  write(line);
  assert.equal(approveProposal(db(), byHand.id, CATALOG, dir).question, " when does the EBB start? ");
  assert.equal(text(), line);
  assert.deepEqual(listProposals(db(), "approved").map(({ id }) => id), [byHand.id]);

  // A real stop between the two: the row cannot be updated.
  const stopped = proposeQuestion(db(), { question: "Which buoy marks the bar?", book: "tide-atlas" }, CATALOG, dir);
  db().exec("create trigger stop before update on proposed_questions begin select raise(abort, 'stopped'); end");
  assert.throws(() => approveProposal(db(), stopped.id, CATALOG, dir), /stopped/);
  const written = `${line}{"question":"Which buoy marks the bar?","book":"tide-atlas","origin":"proposed"}\n`;
  assert.equal(text(), written);
  assert.deepEqual(listProposals(db(), "proposed").map(({ id }) => id), [stopped.id]);
  db().exec("drop trigger stop");
  approveProposal(db(), stopped.id, CATALOG, dir);
  assert.equal(text(), written);
  assert.deepEqual(listProposals(db(), "proposed"), []);
});

async function run(...args: string[]): Promise<string[]> {
  const lines: string[] = [];
  await questionsCommand(args, (line) => lines.push(line));
  return lines;
}

test("the command counts, adds, lists what is proposed, approves and rejects", async () => {
  const file = join(fixture.dir, "eval", "questions.jsonl");
  const appFile = join(fixture.dir, "db", "app.sqlite");
  const indexBytes = readFileSync(join(fixture.dir, "db", "books.sqlite"));
  const shelves = readSeed().shelves.map(({ id }) => id);
  const counts = (byShelf: Record<string, number>, typed: number, proposed: number, waiting: number) => [
    ...shelves.map((id) => `shelf ${id}: ${byShelf[id] ?? 0}`),
    `origin typed: ${typed}`,
    "origin search: 0",
    `origin proposed: ${proposed}`,
    `waiting proposals: ${waiting}`,
  ];
  // The fixture questions have no origin, so they all count as typed.
  const listed = await run();
  assert.deepEqual(listed, counts({ product: 6, ai: 6 }, 12, 0, 0));
  assert.deepEqual(await run("list"), listed);

  // Adding needs no proposals, so it does not make the app database.
  rmSync(appFile, { force: true });
  const added = await run("add", "Which lens does the keeper polish?", "--book", "shape-up", "--heading", "Lighthouse logs");
  assert.deepEqual(added, ["added for shape-up: Which lens does the keeper polish?"]);
  assert.ok(
    readFileSync(file, "utf8").endsWith(
      '{"question":"Which lens does the keeper polish?","book":"shape-up","heading":"Lighthouse logs","origin":"typed"}\n',
    ),
  );
  assert.equal(existsSync(appFile), false);
  assert.deepEqual(await run("proposed"), ["no proposal is waiting."]);

  const appDb = openAppDatabase();
  let ids: number[];
  try {
    const catalog = readSeed();
    ids = [
      { question: "Who rings the harbour bell?", book: "shape-up", heading: "Bell\ntower", note: "two\r\nlines" },
      { question: "Which scion keeps longest?", book: "inspired" },
    ].map((input) => proposeQuestion(appDb, input, catalog).id);
  } finally {
    appDb.close();
  }
  assert.deepEqual(await run("proposed"), [
    `${ids[0]} | shape-up | Who rings the harbour bell? | heading: Bell tower | note: two lines`,
    `${ids[1]} | inspired | Which scion keeps longest?`,
  ]);
  assert.deepEqual((await run()).at(-1), "waiting proposals: 2");

  assert.deepEqual(await run("approve", `${ids[0]}`), [`approved ${ids[0]}: the question file holds it for shape-up.`]);
  assert.deepEqual(await run("reject", `${ids[1]}`), [`rejected ${ids[1]}.`]);
  assert.deepEqual(await run("list"), counts({ product: 8, ai: 6 }, 13, 1, 0));
  assert.deepEqual(readFileSync(join(fixture.dir, "db", "books.sqlite")), indexBytes);
});

test("each stop of the command is one line that says what to do", async () => {
  const file = join(fixture.dir, "eval", "questions.jsonl");
  const before = readFileSync(file, "utf8");
  const stops = async (args: string[], message: RegExp) =>
    assert.rejects(run(...args), (error: Error) => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /\n/);
      return true;
    });

  await stops(["add", "Which buoy is red?", "--book", "coral-atlas"], /not in the library/);
  await stops(["add", "Which buoy is red?"], /^usage: questions /);
  await stops(["add", "Which", "buoy", "is", "red?", "--book", "shape-up"], /^usage: questions /);
  await stops(["add", "Which buoy is red?", "--shelf", "product"], /^usage: questions /);
  await stops(["dance"], /^usage: questions /);
  await stops(["list", "all"], /^usage: questions /);
  await stops(["approve"], /^usage: questions /);
  await stops(["approve", "first"], /give the number of a proposal/);
  await stops(["reject", "0"], /give the number of a proposal/);
  await stops(["approve", "999"], /no proposal with the number 999/);
  await stops(["reject", "999"], /no proposal with the number 999/);
  assert.equal(readFileSync(file, "utf8"), before);

  appendFileSync(file, "not a line of JSON\n");
  try {
    await stops(["list"], /questions\.jsonl is not JSON\. Correct that line/);
  } finally {
    writeFileSync(file, before);
  }
});
