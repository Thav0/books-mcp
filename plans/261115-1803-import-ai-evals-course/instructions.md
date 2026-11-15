# Import the AI Evals course into the ai shelf

Status: done on 2026-11-15, and the results (eval, snapshot diff, decisions) are plan step 13 in `plans/260915-2036-product-books-rag/plan.md`. The backup of the database from before this import is `data/db/books.sqlite.bak-261115-evals`, and the snapshots are `before-evals` and `after-evals`.

Adds four sources to the `ai` shelf, served by `search_ai_knowledge`. All four come from the Maven course AI Evals For Engineers & PMs (Hamel Husain and Shreya Shankar, July-August 2025 cohort), which is copyrighted and for local use only.

| slug | source | files in the build | chunks |
| --- | --- | --- | --- |
| `ai-evals-course-reader` | the course reader, "Application-Centric AI Evals for Engineers and Technical PMs" (163 pages, marked as a draft not to share) | 11 chapter files | 156 |
| `ai-evals-course-lectures` | the 8 lectures as Whisper transcripts, with topic headings | 8 | 168 |
| `ai-evals-course-slides` | the slides and speaker notes of 7 lectures | 7 | 200 |
| `ai-evals-course-sessions` | 12 guest talks, 7 office hours and 10 tool workshop recordings as Whisper transcripts | 29 | 459 |

The course is four sources on purpose, for the reason of step 11's course book and videos: a passage then says whether it comes from the written reader, a spoken lecture, a slide, or a talk or office hours, and you can search one of them with `book`.

## How the master copies were made

The master copies are in `~/Downloads/courses/Product Engineer/AI Evals For Engineers & PMs (July-August)/`, in the folders `reader/`, `lectures/`, `slides/` and `sessions/`, one Markdown file per chapter, lecture, deck or recording. The build files (the heading lists, the reader post-processor, the titles, the golden source and the build script) are in `~/Downloads/courses/Product Engineer/AI Evals build files/`, outside this repo, because the heading lists come from the course text. The two scripts that also fit other courses are in the user skill `epub-to-markdown`: `srt_course_to_md.py` and `insert_headings.py`.

- Transcripts: 41 Whisper `.srt` files, 30.2 hours. `srt_course_to_md.py` collapsed Whisper's repeat loops (one line repeated up to 98 times), left out the 4 files under 20 words per minute, which were nothing but loops (two tool tutorials, the Leonard Tang talk and one office hours), and titled lecture 3 "(partial transcript)", because it keeps only its opening and its last 19 minutes. It fixed misheard names (Hamel, Arize, Braintrust, LangSmith, LangChain, DSPy) and wrote paragraphs of about 700 characters, each after a `<!-- t=HH:MM:SS -->` line that `chunk.ts` turns into the chunk timestamp. Every word left after the loops is kept, checked by word counts at 100%. Whisper turned 35 of the 1,608 transcript paragraphs (1.9% of the words) into Portuguese, and only one lecture paragraph holds Portuguese words (lesson 1 at 00:33:35): the worst files are the LangSmith workshop of homework 1 and 2 (33% of its words), Charles Frye's talk (27%) and the Phoenix workshop of homework 5 (15%). They stay as they are, because only the audio could fix them.
- Headings: Sonnet agents read each transcript and wrote only a JSON list of timestamps and headings, and `insert_headings.py` placed them and would have refused if a single transcript word had changed. The lectures got 94 topic headings, worded after the slide titles, the talks 118, and the office hours 145, one per question asked. The tool workshops have none.
- Slides: the text of each deck in `presentation.xml` order, slide titles as `##`, speaker notes as one paragraph, and build steps merged into their slide. The lesson 7 deck is a truncated zip: `zip -FF` rebuilt its directory, but no slide inside it could be read, so that deck is missing. Its lecture transcript is complete.
- Reader: Marker with `--disable_ocr --paginate_output`, then `marker_to_chapters.py` with the 11 bookmark titles (the sections are numbered), then `finalize_reader.py`, which merges the front matter, writes `# N. Title`, unwraps Marker's internal links and turns dashes into hyphens. Marker to chapter files is 99.92% by word counts. Marker made no code fences, so code reads as plain lines, and the text inside the 16 figures is lost. The build leaves out the front matter (file 00) and the references (file 12).
- Left out of the library, after a look at each: `AI Evals For Engineers & PMs.pdf`, the course schedule page saved as one picture (weeks, lesson rows with recording and slides buttons, guest speakers and office hours, so logistics only); `AIE - Braintrust Intro.pdf`, a 7-slide vendor deck on setting up Braintrust; the `.nfo` file; and a `.txt` file that only links Isaac Flath's public workshop slides.

## Rebuild the RAG copies

```bash
cd ~/Documents/product-books-mcp
zsh "$HOME/Downloads/courses/Product Engineer/AI Evals build files/build-and-embed.sh"
```

The script prints the swap, runs the awk of steps 11 and 12 over reader files 01 to 11 and every lecture, slide and session file, then runs `chunk.ts`, `embed.ts` and a row count for each slug, one after another.

Check, in the order of the script:
- The sizes are 363245, 398475, 108032 and 1060456 bytes.
- `chunk.ts` prints `ai-evals-course-reader: 156 chunks, avg 552 tokens, max 799`, `ai-evals-course-lectures: 168 chunks, avg 571 tokens, max 800`, `ai-evals-course-slides: 200 chunks, avg 123 tokens, max 553` and `ai-evals-course-sessions: 459 chunks, avg 555 tokens, max 800`.
- Each row count equals its chunk count. With 5.3 GB of swap in use, the four embeds took 44, 60, 21 and 110 seconds.

## Golden questions, eval and snapshot diff

The 34 golden questions are in `golden.jsonl` next to this guide (reader 8, lectures 12, slides 3, sessions 11). The import also added the `ai` shelf to the guarded shelves in `src/snapshot.ts` and 10 `ai` guard queries to `eval/guard-queries.jsonl`: 6 that overlap with evals topics and 4 that do not.

```bash
node src/snapshot.ts save before-evals   # run this BEFORE the build above, on the old database
grep -q 'cannot read them all' eval/questions.jsonl || cat plans/261115-1803-import-ai-evals-course/golden.jsonl >> eval/questions.jsonl
node src/eval.ts
node src/snapshot.ts save after-evals
node src/snapshot.ts diff before-evals after-evals
```

Check:
- The eval prints `vector: recall@5 = 185/188` and `hybrid: recall@5 = 186/188`, with `ai 54/54` in both modes and every other shelf at its step 12 numbers, so only the known misses remain.
- The diff shows identical vector results for product, system-design and typescript, one swap of ranks 4 and 5 in one product query, and 8 changed hybrid top-5 lists on the `ai` shelf, which plan step 13 explains.

## If something goes wrong

This puts the backup back over the database, which removes the four sources and leaves every older shelf as it was. The second command undoes the code, guard query and golden question edits.

```bash
cp data/db/books.sqlite.bak-261115-evals data/db/books.sqlite
git checkout src/shelves.ts src/server.ts src/snapshot.ts eval/questions.jsonl eval/guard-queries.jsonl
```

The four RAG copies stay in `data/markdown/` and `data/chunks/`. A run of `chunk.ts` without a slug would chunk them again, so delete those eight files as well when the course should leave the library.

A running Claude session keeps the shelf list it loaded at start, so after the import it must reconnect `product-books` with `/mcp` before `search_ai_knowledge` can search the four new slugs.
