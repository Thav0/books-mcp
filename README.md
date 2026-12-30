# books-mcp

A local search index for knowledge you own, served to AI tools through MCP.

Put in books, courses, talks or notes, and the pipeline builds a search index from them on your machine. Claude Code, or any other MCP client, can then ask "how does Shape Up define appetite?" and get back the passages that answer it, with the source and the chapter path. Your files are never uploaded.

![The library page of the local app: a place to drop a file, the shelves, and each source with its chunks and its health](docs/images/library.webp)

The local app shows what is in the library, imports a file that you drop on it, and checks each import before your AI tools see it. The pictures on this page show an invented library.

It started as a tool for product engineering books. Today it works for any text that is useful to you: if you can turn it into Markdown with headings, it can go in.

## Why use it

- **Your sources stay yours.** Parsing, indexing and search all run on your machine, with no API keys and no upload. The only text that reaches a model is the few passages a search returns.
- **Answers you can check.** Every passage comes with its source and chapter path, and with a timestamp for audio. The model can cite it, and you can open the original at the right place.
- **A small prompt, not a whole book.** The model gets about five passages of up to 800 tokens each, so the answer stays focused and the cost stays low.
- **Knowledge the model does not have.** Private, new or niche material, such as your own books, course notes or internal documents, becomes something an AI tool can use.
- **It finds the idea and the exact word.** Vector search catches a paraphrase, and full-text search catches an exact term such as a name or an acronym. The two rankings are merged.
- **One index, many tools.** Build it once, and every MCP client, script or program can use it. The data is in open formats, JSONL and SQLite.
- **Easy to run and to grow.** It is one SQLite file with no daemon and no vector database server. Shelves keep subjects apart, and the eval and snapshot checks show if a new source made the old ones worse.

## Ways to use it

- **Ask your library.** In Claude Code or another MCP client, ask "how does Shape Up define appetite?" and get the passage, the chapter and the source back.
- **Ground what you write in sources.** Write lessons, summaries, study notes or documentation that cite a book and a chapter instead of the model's memory. The author writes study lessons in another project that call the search tool for the passages they need.
- **Compare sources.** Ask the same question once per book with the `book` option, then compare what each one says.
- **Study from a course or a talk.** Index lecture subtitles and saved course pages, then ask questions, ask for a quiz, or find the moment in a recording, because audio results carry a timestamp.
- **Search your own notes and documents.** Meeting transcripts, runbooks, design documents or saved web pages are searchable as soon as they are Markdown. It is a single-user tool, so each person runs their own copy.
- **Build on top of it.** Read the JSONL chunks in your own scripts, for example to make flashcards or a static site, or import the search functions into an app. A skill or an agent can be grounded in one method book by calling the tool for the passages it needs.

The technical routes are in "Let other tools use the knowledge" below.

## How it works

```mermaid
flowchart LR
    file["Your file"] -- convert --> md["Markdown with headings"] -- chunk --> chunks["Chunks"] -- embed --> index[("SQLite index")]
    tool["Your AI tool"] -- question --> server["MCP server"] -- search --> index
    index -. "passages with sources" .-> tool
```

A file (PDF, EPUB, subtitles or any text) becomes Markdown with headings, then chunks, then rows in one SQLite file that holds vectors and full text. The MCP server searches that file for your AI tool.

1. **Parse.** Each source becomes one Markdown file with real `#` headings. Marker reads PDF, pandoc reads EPUB and many other formats, and a small script reads Whisper subtitles.
2. **Chunk.** The Markdown is cut at headings, never at a fixed size, so every chunk carries its chapter path.
3. **Embed and store.** Each chunk gets a vector from a local embedding model and a row in a full-text index. Both live in one SQLite file.
4. **Serve.** An MCP server offers one search tool per shelf. A shelf is a group of sources, for example "product books" or "system design". A search only looks inside its shelf, so a new subject does not compete with the old ones for the top results.

The whole pipeline and the server run on your machine. There are no API keys, no daemon and no vector database server. The folder `data/` is gitignored, so your sources never reach git.

New to RAG? Read [docs/rag-primer.md](docs/rag-primer.md) first.

## What can go in

| Source | How it becomes Markdown |
| --- | --- |
| PDF | Marker, with or without OCR |
| EPUB | `src/ingest/epub-to-md.ts`, which uses pandoc |
| Subtitles from audio or video | `src/ingest/srt-to-md.ts`, for any Whisper that writes `.srt` |
| Web pages, Word files, notes, saved course pages | pandoc or any converter that writes Markdown with headings, for example `pandoc notes.docx -t gfm -o data/markdown/my-notes.md` |

The only rule is a Markdown file in `data/markdown/` with real headings. A file with a single `#` and nothing else still works, but citations will only name the source. For audio, a comment on its own line such as `<!-- t=00:12:30 -->` before a paragraph adds a timestamp to the chunk.

## Requirements

- Node 24 or newer and pnpm. TypeScript runs directly, with no build step. Only the screen of the local app is built, by `pnpm ui`.
- For PDF: [Marker](https://github.com/datalab-to/marker), installed with `uv tool install marker-pdf` (it needs Python 3.12, for example `uv --python 3.12`).
- For EPUB and other formats: `pandoc` (`brew install pandoc`).
- For audio: any Whisper that writes `.srt`. On Apple Silicon, `uv tool install mlx-whisper`.

You only need the tools for the formats you have.

## Setup

```bash
git clone https://github.com/Thav0/books-mcp.git
cd books-mcp
pnpm install
mkdir -p data/raw data/markdown data/chunks data/db
```

## Add a source

Copy the file into `data/raw/` with a short name such as `my-book.pdf`. The name (the slug) becomes the source id in every citation.

Parse it into `data/markdown/` with the command for its format:

```bash
# PDF with a text layer
marker_single data/raw/my-book.pdf --output_dir data/markdown --output_format markdown --disable_image_extraction --disable_ocr

# Scanned PDF (slow, uses OCR)
marker_single data/raw/my-book.pdf --output_dir data/markdown --output_format markdown --disable_image_extraction

# EPUB
node src/ingest/epub-to-md.ts data/raw/my-book.epub

# Subtitles from an audiobook or a video
node src/ingest/srt-to-md.ts data/raw/my-book.srt
```

Build the index for it, then try a search from the terminal:

```bash
node src/ingest/chunk.ts my-book
node src/ingest/embed.ts my-book
node src/query.ts "your question" my-book
```

The first `embed` run downloads the embedding model `nomic-embed-text-v1.5` (a few hundred MB) into the Hugging Face cache. Later runs work offline. Leave out the name to process every source.

Last, the source needs a shelf. The shelves and the sources are rows in the index, in the tables `shelves` and `sources`, and the server builds its tools and its instructions from them, so a Claude session in any project knows which sources exist before it searches. A shelf has a tool name and a description. The description tells the model when to call the tool, so it says what the shelf covers. `examples/library.example.json` holds the author's own shelves and is only an example.

A library made by an earlier version has no such tables yet. `node src/cli.ts migrate` adds them from that example file, after it has made a checked backup in `data/backups/`, and `node src/cli.ts migrate --dry-run` shows first what it would do. `node src/cli.ts backup` makes a backup at any time. `node src/cli.ts restore` lists the backups, and with the name of one it brings that one back.

### Import a source as a job

A new source and its shelf are added with `import`, which runs the file through every stage as a job:

```bash
node src/cli.ts import my-book.md --shelf my-shelf --dry-run   # the quality report only, nothing is kept
node src/cli.ts import my-book.md --shelf my-shelf             # a job that runs up to review
node src/cli.ts jobs                                           # every job, its state, and whether it is live
node src/cli.ts jobs resume <job id>                           # goes on with a job that stopped
node src/cli.ts jobs cancel <job id>                           # stops a queued or running job
node src/cli.ts guard <job id>                                 # what the guard found for the job
node src/cli.ts promote <job id>                               # puts the source into the live index, after a backup
node src/cli.ts promote <job id> --accept "<note>"             # the same, after you read what the guard found
node src/cli.ts discard <job id>                               # throws the job away
```

A job waits in review and changes nothing in the live index until it is promoted.

`import` reads an EPUB, a PDF with a text layer, a Word document, a saved web page, a Markdown or plain text, and SRT or VTT subtitles. It needs no outside program for any of them. The content of the file decides its type, not its name. A file whose name claims another type, an archive that unpacks to far more than it declares, and an archive with a path that leaves it are each refused with one plain sentence.

```bash
node src/cli.ts converters                                               # the converters of each file type, and the outside programs it found
node src/cli.ts import my-book.pdf --shelf my-shelf --converter marker   # another converter than the default one
node src/cli.ts import my-book.pdf --shelf my-shelf --dry-run --compare liteparse,pdf-inspector   # two converters side by side
node src/cli.ts import my-book.epub --shelf my-shelf --allow-duplicate   # a file that the library already holds
```

A PDF takes its headings from its own bookmarks when it has them, and from the font sizes when it has none. `--compare` runs two converters on one file in a dry run and prints the headings at each level, the words and the chunks of each one, so you can pick the converter that reads your file best. Marker and pandoc are used only when you name them with `--converter`.

Before the text is chunked, a cleaning step removes zero width and control characters, remote images and HTML comments from it.

`import` stops for a file that is already in the library, and `--allow-duplicate` lets it through. The guard then adds what its queries cannot see. It warns when the words of the new source are already in the library under another slug, for example from a file in another format. It adds a note for content that asks for a second look: a line that reads like an order to an AI tool, a long run of base64, or a string shaped like a secret. A note never stops a promote.

The first import with this version gives each older source a hash of its words. It reads the Markdown files of the library for that, writes one column of the `sources` table, and names every source whose Markdown file is missing.

The last stage of a job is the guard. It loads the new source into a copy of the index, then asks the live index and the copy the same things: every golden question, and the guard queries of the shelf the source joins and of every guarded shelf. Each search asks for five results, as a tool call does.

- It blocks when a golden question of another source had its expected passage in the top five and has lost it, when the copy does not hold each chunk of the file exactly once, or when a vector result changed on a shelf the source does not join.
- It warns when a top five lost passages or got another first place, or when MRR@5 of the shelf fell by more than 0.02.
- The golden questions of the new source itself are shown with their rank on the copy, and they never stand in the way.

`promote` stops on a block or a warning and leaves the live index as it was. When you have read the lines and want the source live anyway, `promote <job id> --accept "<note>"` keeps your note in the folder of the job and goes on. A note covers only the findings that were on screen before you wrote it: when the index or the question files changed since the guard ran, `promote` runs the guard again, and a finding that is new stops it once more. Two blocks cannot be accepted, the row count and the vector result of another shelf, because they say that the copy or the search is wrong and not the source.

The scripts in `src/ingest/` still serve the sources that were made before the jobs. `embed` stops for a slug that has no row in `sources`, and for a source that an import job made.

## Run the local app

`pnpm app` builds the screen and starts one small local server that shows it in the browser.

```bash
pnpm app                           # builds the screen, starts on port 4319 and opens the link in the browser
pnpm ui                            # builds the screen only, into ui/site
node src/cli.ts app                # starts with the screen that is already built
node src/cli.ts app --port 5000    # another port
node src/cli.ts app --no-open      # prints the link and opens nothing
```

The screen is a React app in `ui/`. Its built files are not kept in git, so build it once after `pnpm install` and again after an update. Without the built files the server still answers with its API, and with a plain page that says the screen is not built.

### The screen

The screen has eight pages:

- **Library**: the shelves and their sources with chunk counts and health, the last eval, and a place to drop a file.
- **Imports**: drop or pick a file, read what the intake rules say about it, try a dry run, and start the import. The page of a job shows its stages, its progress and its log while it runs, and then what the guard found, with Promote and Discard. A block or a warning of the guard needs a note before the promote.
- **Source**: one source with its overview, its headings, its chunks, its golden questions and its history. The chunk table draws only the rows in view, so a source of 10,000 chunks scrolls with no pause.
- **Search**: a question against a shelf or one source, in hybrid, vector or text mode. Each passage shows its ranks and scores, and a side panel shows the time of each step and the exact text that an AI tool receives. A result can be saved as a golden question.
- **Quality**: the eval scoreboard by shelf with its history and the baseline, the missed questions, the golden set with the proposed questions, the guard queries with the snapshots, and the experiments.
- **Connect**: a text to paste for each client program, a test of the connection in three steps, the tools and the instructions that a client is told, and the recent calls.
- **Activity**: what happened in the library, by day.
- **Settings**: the library folder, how passages are wrapped and the limits for a file, the performance numbers, the converters and whether each is installed, the model, the backups with restore, and the privacy switches.

An import shows each stage while it runs, with the count of chunks and the time left. You can close the window, and the import keeps running.

![An import that is embedding: three stages are done, and a bar shows how many chunks have a vector](docs/images/import-progress.webp)

A finished import waits in review, and your AI tools do not see it yet. The page shows what the guard found, and you choose Promote or Discard.

![An import that waits in review: the guard found 0 blocks and 0 warnings, and the Promote and Discard buttons are below](docs/images/import-review.webp)

The Search page shows the passages for a question, marks the words of the question, and gives each passage its rank by meaning and by words.

![A search for "How long should a user interview be?" with three passages and their ranks](docs/images/search.webp)

The Connect page tests the connection: it starts the search server as an AI tool would, lists its tools and runs one search.

![The connection test with three steps that passed](docs/images/connect.webp)

A file dropped anywhere in the window opens the import page with it. The import flow works with the keyboard alone, every page has a light and a dark look, and the "Learn" switch shows or hides the short explanations. Every status is an icon and a word, never a color alone. A page that waits says so, and a page whose request failed says what failed and offers to try again.

The page keeps the token only in the tab, and removes it from the address at once. A tab left from an earlier start shows a plain page that says to open the new link, and the new link pasted into that tab brings the app back.

### The server

The start prints one line with the link, `books-mcp app: http://127.0.0.1:4319/#token=...`. The token is new at each start. It stands after the `#`, a part of an address that a browser never sends to a server, and the page sends it in the `Authorization` header of each call. A call with the token of an earlier start gets an answer that says to open the new link. If the port is taken, the start says so and ends.

The server listens only on `127.0.0.1`, so no other machine reaches it. It still checks every request, because a web page that you visit can ask your browser to call a local address:

- A request whose `Host` is not the address of the app gets 403. This holds for the pages too.
- A request to `/api` that comes from another origin gets 403, and no answer carries a header that would open the API to another site.
- A request to `/api` without the token in its header gets 403. A token in the address or in a cookie does not count.
- Every page carries a content security policy that allows scripts, styles, fonts and calls only from the app itself.

`GET /api/routes` lists every route. In short, the API offers:

- The library: the shelves, the sources, the headings and the chunks of a source, and a search that gives what a tool call gives.
- Uploads: a file goes to disk as a stream, is checked by the intake rules, and can be tried in a dry run with one or two converters.
- Jobs: start an import, follow its stages and its progress on the event stream (`GET /api/events`), cancel, resume, promote and discard. Jobs run one after the other.
- Quality: the stored eval runs and a new run, the golden questions and the proposed ones, the guard queries, the snapshots and the experiments.
- Connect: the tools and the instructions that a client program is told, a text to paste for each client program, a test of the connection, and the log of the calls.
- Operations: the activity list, the backups with restore, and the settings.

The server writes no file of another program, and it does not remove or move a source, edit a shelf, or run an experiment. Those stay with the command line.

The server process starts small, at about 125 MB, and answers its first request in well under a second, because it never loads the embedding model. An import runs in a worker process that gives its memory back when it ends, and a dry run and the first look at a dropped file run in a process of their own. A search that embeds its question (the hybrid and the vector mode) runs in a process of its own too, so it takes about 0.3 seconds and the server stays near 140 MB. A search of the words alone needs no model and is answered by the server itself in a few milliseconds.

## Use it from Claude Code

```bash
claude mcp add --transport stdio --scope user books-mcp -- "$(which node)" "$(pwd)/src/server.ts"
```

Run it from the repo folder. `--scope user` makes the tools available in every Claude Code session on this machine, not only in this repo.

Claude Code starts `node` from its own `PATH`. If your default Node is older than 22.18, it cannot strip the TypeScript types and the server fails to start without a message. In that case use the absolute path to a Node 24 binary instead of `$(which node)`.

Restart Claude Code, or open a new session anywhere, and ask a question about your sources.

## Let other tools use the knowledge

The author uses the index from Claude Code. Other tools can use it in three ways.

**Over MCP.** Any MCP client that can start a stdio server can call the search tools. Give it the command `node` with the argument `/absolute/path/to/books-mcp/src/server.ts`. Most clients take a JSON entry like this one, and only the key names change from client to client:

```json
{
  "mcpServers": {
    "books-mcp": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/books-mcp/src/server.ts"]
    }
  }
}
```

Each search tool takes `query`, an optional `book` (the slug of one source of that shelf) and a `limit` from 1 to 10 (default 5). It returns one text block per passage. Each block starts with `Source: book > chapter path`, followed by ` @ hh:mm:ss` for audio, then the passage text inside a `<passage>` tag, so a model can tell the text of a document from the rest of the conversation. A wrong `book` gets an answer that lists the right slugs. The tool `list_library` lists every source with its slug, title, shelf and tool.

The server looks at the index again before each call, so a source or a shelf that was added while a session runs works with no restart. It also notes each call (the tool, the question, the number of passages and the time, never the passage text) in `data/db/app.sqlite`. A file `data/settings.json` with `{"callLog": false}` turns that off, and `{"wrapPassages": false}` gives the blocks without the tag.

**As plain files.** `data/chunks/my-book.jsonl` has one JSON object per line with the fields `id`, `book`, `headings`, `text`, `timestamp` and `tokens`, so any script can read it. The SQLite file `data/db/books.sqlite` holds the same chunks in the table `chunks`, next to the vectors and the full-text index.

**As code.** `src/search.ts` exports `searchHybrid(db, query, limit, books)` and `searchVector(db, query, limit, books)`, and `openDatabase({ readOnly: true })` in `src/db.ts` gives the `db`. Import them from your own TypeScript on Node 24.

## Check that it works

`eval/questions.jsonl` holds golden questions, one JSON object per line: `{"question": "...", "book": "my-book", "heading": "words from the expected chapter title"}`. The heading is optional. `node src/eval.ts` prints recall@5 for each mode and each shelf, so you can see if a change made search better or worse. The file holds questions and chapter titles only, never book text, so it is safe to commit.

Under those lines the eval prints hit@1, recall@5 and MRR@5 for each shelf, and a verdict for each miss: "wrong label" when the expected source is in the top five under another heading, "crowded out" when one other source of the shelf fills the top five, and "real miss" otherwise. A question counts only while its source is in the library, and the eval says how many do not count. Each run is stored in `data/db/app.sqlite`. `node src/cli.ts eval --pin` makes a run the baseline, and every later run lists the questions whose result changed against it. The vectors of the questions are cached there too, so a second run embeds nothing.

```bash
node src/cli.ts questions                                        # how many questions each shelf has
node src/cli.ts questions add "<question>" --book <slug>         # adds a golden question
node src/cli.ts questions proposed                               # questions that an AI client proposed
node src/cli.ts questions approve <number>                       # moves a proposal into the question file
```

An AI client can propose a golden question through the tool `propose_golden_question`. The tool exists only while `"proposeQuestions": true` is in `data/settings.json`, and a proposal reaches the question file only when you approve it.

Adding a source can move the results of the shelves you already use, because the full-text scores use statistics from the whole index. To measure it, run `node src/snapshot.ts save before`, add the source, run `node src/snapshot.ts save after`, then run `node src/snapshot.ts diff before after`. The diff lists every query whose top five results changed. The queries come from `eval/guard-queries.jsonl` and from the golden questions of every shelf whose `guarded` column is 1 in the table `shelves`. Both match the author's shelves, so change them to yours. The guard of an import does this by itself, and `node src/cli.ts guard replay before after --shelf <shelf id>` reads two saved snapshots the way the guard would read an import into that shelf.

A change to how chunks are made can move every result, so it is tried on a copy first:

```bash
node src/cli.ts experiment run merge-small-chunks [--under 50]   # joins chunks under 50 tokens to a neighbour, on a copy
node src/cli.ts experiment list
node src/cli.ts experiment show <id>                             # the Before and After table of the eval
node src/cli.ts experiment promote <id>                          # replaces the live index with the copy, after a backup
node src/cli.ts experiment discard <id>
```

The run measures the eval before and after on the copy and changes nothing that is live. A promote is refused when the library changed since the run.

## Limits

- Only text is indexed. Images and diagrams are not searched.
- The tool returns passages, not answers. The model that calls it writes the answer.
- The passages a search returns are sent to the model you use. With a cloud model, its provider receives those passages as part of the conversation.
- The embedding model is fixed to `nomic-embed-text-v1.5`. Its name is one constant in `src/embedding.ts`, and changing it means embedding every source again.
- It is a single-user tool for one machine. There are no accounts and no sharing.

## Layout

```
src/paths.ts            where the library folder is: data/, or the folder that BOOKS_MCP_HOME names
src/ingest/             one script per stage: srt-to-md, epub-to-md, chunk, embed
src/db.ts               the index file: schema, write lock, copy and replace
src/catalog.ts          the shelves and the sources, read from the index
src/search.ts           vector, full-text and hybrid search, shared by the server and the terminal
src/server.ts           the entry of the MCP server, and src/mcp.ts its tools, one per shelf
src/cli.ts              migrate, backup, restore, the import jobs with promote and discard, eval, guard, experiment, app
src/pipeline/           the stages of an import job, the guard as its last stage, promote and discard
src/convert/            one converter for each file type, and the outside programs that can stand in for one
src/guard/              the intake rules for a new file, the cleaning of its text, and the duplicate checks
src/app/                the local server of the app: its checks, its routes, the event stream and the contract types
ui/                     the screen of the app, a React app that pnpm ui builds into ui/site
src/quality/            the eval and its stored runs, the guard rules, snapshots, golden questions, experiments
src/query.ts            search from the terminal
src/eval.ts             recall check against the golden questions
src/snapshot.ts         save and compare ranked results before and after a change
eval/                   golden questions and guard queries
examples/               the author's shelves as a file, used by migrate
test/                   tests on a small invented library, run with pnpm test
docs/                   the primer and ideas, and in docs/images the pictures of this page
plans/                  the plan with every decision and why, plus research reports
```

The detailed plan is in `plans/260915-2036-product-books-rag/plan.md`.

## License

MIT. The pipeline is yours to reuse. The sources you feed it stay yours and are never part of this repo. Only index content you have the right to use.
