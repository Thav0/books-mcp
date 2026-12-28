// A fixture library with invented text, written into a temporary folder when a test runs.
// Nothing here imports from src/ at the top: src/paths.ts reads the library folder once, so a test can
// still set BOOKS_MCP_HOME after importing this file and before importing anything from src/.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";

const ROOT = resolve(import.meta.dirname, "../..");

// The slugs of today's product and ai shelves, because the server accepts no others.
export const FIXTURE_SOURCES = [
  "shape-up",
  "inspired",
  "lean-analytics",
  "the-ai-playbook",
  "ai-engineering",
  "ai-evals-course-lectures",
] as const;

export type FixtureSource = (typeof FIXTURE_SOURCES)[number];

export const TRANSCRIPT_SOURCE: FixtureSource = "lean-analytics";

// The question with the wrong label below, so the eval always has one miss to print.
export const PLANNED_MISS = "paraffin canister soot";

// Every section is one line: its heading, then words that no other section uses.
const SECTIONS: Record<FixtureSource, { title: string; topics: string[] }> = {
  "shape-up": {
    title: "Harbour Notebook",
    topics: [
      "Lighthouse logs: lantern wick foghorn headland",
      "Mooring ropes: hawser bollard splice tarred",
      "Tide tables: ebb neap sandbar mooncycle",
      "Buoy painting: buoy ochre scraper barnacle",
      "Signal flags: pennant halyard semaphore bunting",
      "Ferry tickets: turnstile stub fare gangway",
      "Net mending: twine needle mesh cork",
      "Ice storage: icehouse sawdust slab chute",
      "Crane upkeep: winch pulley grease jib",
    ],
  },
  inspired: {
    title: "Valley Almanac",
    topics: [
      "Orchard irrigation: sluice furrow quince drip",
      "Grafting knives: scion rootstock raffia whetstone",
      "Frost watch: brazier thermometer blossom sacking",
      "Bee hives: apiary comb smoker nectar",
      "Fruit crates: crate slat stencil pallet",
      "Cider pressing: pomace press cask yeast",
      "Pruning ladders: ladder secateurs spur canopy",
      "Soil samples: loam auger acidity compost",
      "Scarecrow repairs: straw burlap crow stake",
    ],
  },
  "lean-analytics": {
    title: "Night Line Talks",
    topics: [
      "Tram timetables: depot headway terminus interchange",
      "Overhead wires: catenary insulator pantograph spark",
      "Rail grinding: railhead grinder corrugation shim",
      "Driver rosters: roster relief overnight handover",
      "Stop shelters: bench glazing awning kerb",
      "Lost property: umbrella glove locker claimant",
      "Points switching: lever frog interlock tongue",
      "Sand boxes: hopper gravel traction nozzle",
      "Bell codes: chime gong stroke cord",
    ],
  },
  "the-ai-playbook": {
    title: "Potter Journal",
    topics: [
      "Kiln firing: kiln cone bisque soak",
      "Clay wedging: clay wedge plaster bubble",
      "Glaze recipes: feldspar silica celadon sieve",
      "Wheel throwing: wheel rib rim trimming",
      "Drying shelves: greenware rack draught crack",
      "Studio ventilation: extractor duct filter fume",
      "Mould casting: mould slip pour seam",
      "Market stall: teapot pricetag hamper buyer",
      "Wood ash: ash lye barrel ladle",
    ],
  },
  "ai-engineering": {
    title: "Parish Ledger",
    topics: [
      "Hay meadows: scythe swath windrow aftermath",
      "Hedge laying: hawthorn billhook pleacher binder",
      "Pond dredging: silt reed newt dredger",
      "Dry walling: coping throughstone batter footing",
      "Owl boxes: owlet pellet perch nestbox",
      "Stile carpentry: stile oak mortise dowel",
      "Sheep counting: ewe paddock tally fleece",
      "Well testing: borehole turbidity bucket chlorine",
      "Path surveys: waymark footpath bridleway cairn",
    ],
  },
  "ai-evals-course-lectures": {
    title: "Summit Diary",
    topics: [
      "Hut bookings: bunk reservation latecomer deposit",
      "Snow poles: snowpole drift reflector rime",
      "Radio checks: antenna callsign static relay",
      "Stove fuel: paraffin canister flame soot",
      "Water melting: snowmelt kettle jerrican tarn",
      "Boot drying: boot insole gaiter hook",
      "Avalanche drills: probe beacon shovel slope",
      "Guest register: signature initials visitor inkwell",
      "Mule supplies: mule saddle satchel trail",
    ],
  },
};

const QUESTIONS: { question: string; book: FixtureSource; heading?: string }[] = [
  { question: "Who trims lantern wick when foghorn sounds?", book: "shape-up", heading: "Lighthouse logs" },
  { question: "hawser splice bollard", book: "shape-up" },
  { question: "sluice furrow quince drip", book: "inspired", heading: "Orchard irrigation" },
  { question: "Which scion suits rootstock raffia?", book: "inspired" },
  { question: "depot headway terminus", book: "lean-analytics", heading: "Tram timetables" },
  { question: "catenary insulator pantograph", book: "lean-analytics", heading: "Overhead wires" },
  { question: "bisque cone soak", book: "the-ai-playbook", heading: "Kiln firing" },
  { question: "feldspar silica celadon", book: "the-ai-playbook" },
  { question: "scythe swath windrow", book: "ai-engineering", heading: "Hay meadows" },
  { question: "coping batter footing", book: "ai-engineering", heading: "Dry walling" },
  { question: "antenna callsign relay", book: "ai-evals-course-lectures", heading: "Radio checks" },
  { question: PLANNED_MISS, book: "ai-evals-course-lectures", heading: "Avalanche drills" },
];

const GUARD_QUERIES = [
  { query: "ebb neap sandbar", shelf: "product" },
  { query: "apiary nectar", shelf: "product" },
  { query: "pantograph spark", shelf: "product" },
  { query: "celadon sieve", shelf: "ai" },
  { query: "ewe paddock fleece", shelf: "ai" },
  { query: "mule saddle trail", shelf: "ai" },
];

const WHO = ["warden", "clerk", "volunteer", "keeper", "steward", "surveyor"];
const DOES = ["notes", "checks", "counts", "compares", "sorts", "marks"];
const WHEN = ["each morning", "after rain", "on Friday", "before dusk", "every spring", "at midday"];

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(random: () => number, list: string[]): string {
  return list[Math.floor(random() * list.length)]!;
}

// The words take turns, so four sentences already use all of them.
function paragraph(random: () => number, words: string[], sentences: number): string {
  return Array.from({ length: sentences }, (_, i) => {
    const [a, b] = [words[i % words.length], words[(i + 1) % words.length]];
    return `The ${pick(random, WHO)} ${pick(random, DOES)} the ${a} and the ${b} ${pick(random, WHEN)}.`;
  }).join(" ");
}

// Four sections take a special shape, one for each branch of the chunker.
function paragraphsOf(random: () => number, heading: string, words: string[]): string[] {
  const write = (sentences: number) => paragraph(random, words, sentences);
  // One paragraph above the size limit, which has to be cut inside.
  if (heading === "Tide tables") return [write(70)];
  // Many paragraphs that are small alone and too big together.
  if (heading === "Pond dredging") return Array.from({ length: 6 }, () => write(12));
  // A very short section.
  if (heading === "Wood ash") return [`Only the ${words[0]} is noted.`];
  // The page anchor and the image line that a PDF converter leaves behind.
  if (heading === "Grafting knives") {
    return [`<span id="page-4-1"></span>${write(4)}`, "![hand sketch](images/sketch-4.png)", write(4), write(4)];
  }
  return [write(4), write(4), write(4)];
}

function time(seconds: number): string {
  return [seconds / 3600, (seconds / 60) % 60, seconds % 60]
    .map((part) => String(Math.floor(part)).padStart(2, "0"))
    .join(":");
}

function markdownOf(slug: FixtureSource, seed: number): string {
  const random = mulberry32(seed);
  const { title, topics } = SECTIONS[slug];
  const blocks = [`# ${title}`];
  let seconds = 70;
  topics.forEach((topic, i) => {
    const [heading, words] = topic.split(": ") as [string, string];
    if (i % 3 === 0) blocks.push(`## Part ${i / 3 + 1}`);
    blocks.push(`### ${heading}`);
    for (const text of paragraphsOf(random, heading, words.split(" "))) {
      if (slug !== TRANSCRIPT_SOURCE) blocks.push(text);
      else {
        blocks.push(`<!-- t=${time(seconds)} -->\n${text}`);
        seconds += 95;
      }
    }
  });
  return `${blocks.join("\n\n")}\n`;
}

const jsonl = (rows: object[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

async function writeMarker(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ".fixture-library"), "");
}

export async function writeFixtureFiles(dir: string): Promise<void> {
  await writeMarker(dir);
  await mkdir(join(dir, "markdown"), { recursive: true });
  await mkdir(join(dir, "eval"), { recursive: true });
  // The frozen copy of the embed script opens the database and does not create its folder, so the library
  // has to bring it.
  await mkdir(join(dir, "db"), { recursive: true });
  for (const [i, slug] of FIXTURE_SOURCES.entries()) {
    await writeFile(join(dir, "markdown", `${slug}.md`), markdownOf(slug, i + 1));
  }
  await writeFile(join(dir, "eval", "questions.jsonl"), jsonl(QUESTIONS));
  await writeFile(join(dir, "eval", "guard-queries.jsonl"), jsonl(GUARD_QUERIES));
}

export type CommandOutput = { stdout: string; stderr: string };

function runCommand(script: string, library: string, ...args: string[]): CommandOutput {
  const result = spawnSync(process.execPath, [join(ROOT, script), ...args], {
    encoding: "utf8",
    env: { ...process.env, BOOKS_MCP_HOME: library, BOOKS_MCP_EMBEDDER: "fake" },
  });
  if (result.status !== 0) {
    throw new Error(`${script} exited with ${result.status}:\n${result.stdout}${result.stderr}`);
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

export type FixtureLibrary = { dir: string; slugs: FixtureSource[]; chunk: CommandOutput; embed: CommandOutput };

// A library as the code before the catalog made it: the three old tables and no catalog.
export async function buildLegacyLibrary(dir: string): Promise<FixtureLibrary> {
  await writeFixtureFiles(dir);
  const chunk = runCommand("src/ingest/chunk.ts", dir);
  const embed = runCommand("test/old-server/embed.ts", dir);
  return { dir, slugs: [...FIXTURE_SOURCES], chunk, embed };
}

// The same library after the migration.
export async function buildFixtureLibrary(dir: string): Promise<FixtureLibrary & { migrate: CommandOutput }> {
  const legacy = await buildLegacyLibrary(dir);
  return { ...legacy, migrate: runCommand("src/cli.ts", dir, "migrate") };
}

export async function makeTempLibrary(): Promise<{ dir: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "books-mcp-fixture-"));
  // Windows keeps a database file busy for a moment after it closes.
  return { dir, remove: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

// An index of real size for timing checks: short texts and random unit vectors, without any Markdown.
export async function fillLargeIndex(
  dir: string,
  { chunks = 12000, books = 40, seed = 1 }: { chunks?: number; books?: number; seed?: number } = {},
): Promise<{ chunks: number; books: number }> {
  const { createSchema } = await import("../../src/db.ts");
  const { DIMENSIONS } = await import("../../src/embedding.ts");
  await writeMarker(dir);
  await mkdir(join(dir, "db"), { recursive: true });

  const random = mulberry32(seed);
  const words = Object.values(SECTIONS).flatMap((s) => s.topics.flatMap((t) => t.split(": ")[1]!.split(" ")));
  const db = new DatabaseSync(join(dir, "db", "books.sqlite"), { allowExtension: true });
  try {
    sqliteVec.load(db);
    createSchema(db);
    const insertChunk = db.prepare("insert into chunks (id, book, headings, text, tokens) values (?, ?, ?, ?, ?)");
    const insertVec = db.prepare("insert into chunks_vec (id, embedding) values (?, ?)");
    const insertFts = db.prepare("insert into chunks_fts (id, headings, text) values (?, ?, ?)");

    db.exec("begin");
    for (let i = 0; i < chunks; i++) {
      const book = `bulk-${String(i % books).padStart(2, "0")}`;
      const id = `${book}#${Math.floor(i / books)}`;
      const headings = [`Bulk notes ${i % books}`, `Page ${Math.floor(i / books) + 1}`];
      const text = Array.from({ length: 24 }, () => pick(random, words)).join(" ");
      const vector = Float32Array.from({ length: DIMENSIONS }, () => random() * 2 - 1);
      const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
      insertChunk.run(id, book, JSON.stringify(headings), text, Math.ceil(text.length / 4));
      insertVec.run(id, vector.map((v) => v / norm));
      insertFts.run(id, headings.join(" > "), text);
    }
    db.exec("commit");
  } finally {
    db.close();
  }
  return { chunks, books };
}
