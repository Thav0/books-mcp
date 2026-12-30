# CLAUDE.md

Instructions for Claude sessions in this repo. Read `plans/260915-2036-product-books-rag/plan.md` before doing anything, it holds every decision, the current step and the acceptance criteria.

## What this is

A local RAG pipeline over text the owner has the right to use (copyrighted books, a course, transcripts, notes), served to Claude Code and any other MCP client with one search tool per shelf. It started with product engineering books and now also serves a system design shelf and a course shelf. Node 24 + TypeScript, run directly with `node file.ts`, no build step, except the screen of the app in `ui/` (React, built by Vite with `pnpm ui`). SQLite via `node:sqlite` with `sqlite-vec` and FTS5. Embeddings in-process with `@huggingface/transformers`. See `README.md` for the user-facing view and `docs/rag-primer.md` for the concepts.

## Working style (the owner is learning RAG and backend, this matters more than speed)

- Act as a Staff Engineer mentor. Explain the concept first in plain words with a React or Next.js analogy, say why, then give exactly one block to run (one command or one script) and stop. Wait for the owner's test output before the next block.
- One or two Socratic questions at most, after the explanation, answerable from frontend experience.
- Never scaffold several steps at once. Never write the whole codebase. A step is done when its acceptance criterion in the plan passes on the owner's terminal.
- Reply in English unless the owner switches language.
- No em dashes anywhere, in prose, code comments or commits.

## Hard rules

- Never open, cat, grep, head or quote anything under `data/`. The books are copyrighted. Structural checks that print no book text (line counts, file sizes, exit codes) are the limit, and only when asked.
- `data/` stays gitignored. Nothing derived from book text is committed, except the questions and chapter titles in `eval/questions.jsonl`.
- No external daemons (no Ollama, no Chroma, no Docker). Everything is a Node process or a one-off CLI.
- Keep TypeScript inside `erasableSyntaxOnly`: no enums, no parameter properties, no namespaces. `pnpm typecheck` must stay clean.
- Each pipeline stage reads the previous stage's files on disk and writes its own. Never chain stages in memory.
- Export the pure function of each stage. CLI entry points are `if (process.argv[1] === import.meta.filename) await main(...)`.
- Markdown files only in `plans/` or `docs/`, except `README.md` and this file.

## Commands

```bash
pnpm typecheck
pnpm test                             # a small invented library with a fake embedder, never data/
node src/cli.ts migrate [--dry-run]   # adds the catalog tables to a library made before them, after a backup
node src/cli.ts backup
node src/cli.ts restore [name]        # with no name it lists the backups
node src/cli.ts import <file> --shelf <id> [--converter <id>] [--allow-duplicate]   # a job up to review
node src/cli.ts import <file> --shelf <id> --dry-run [--compare <id>,<id>]          # only the quality report, or two converters side by side
node src/cli.ts converters            # the converters of each file type, and the outside programs found
node src/cli.ts jobs                  # every job, and whether it is live
node src/cli.ts jobs resume <id>
node src/cli.ts jobs cancel <id>
node src/cli.ts guard <id>            # what the guard found for a job that waits in review
node src/cli.ts promote <id> [--accept "<note>"]   # stops on a block or a warning of the guard until the owner accepts it
node src/cli.ts discard <id>
node src/cli.ts eval [--pin]          # the eval with hit@1, MRR@5 and verdicts, stored in data/db/app.sqlite
node src/cli.ts questions             # golden questions: list, add, proposed, approve, reject
node src/cli.ts guard replay <before> <after> --shelf <id>   # the guard rules on two saved snapshots
node src/cli.ts experiment run merge-small-chunks   # a chunking change on a copy, then list, show, promote, discard
pnpm ui                               # builds the screen of the app (ui/, React and Vite) into ui/site, which is not kept in git
pnpm app                              # builds the screen, then starts the app
node src/cli.ts app [--port <n>] [--no-open]   # the local server of the app on 127.0.0.1:4319, its start line holds the link with the token
pnpm test:slow                        # by hand: the real model, a 200 MB upload and a large index
node src/ingest/chunk.ts [slug]
node src/ingest/embed.ts [slug]       # step 3a
node src/query.ts "question" [shelf or book]   # shelf: product, posthog, system-design, grokking, typescript, ai, inventory-pricing
node src/eval.ts                      # step 3d
node src/snapshot.ts save before      # step 8: save before and after any change to the library
node src/snapshot.ts diff before after
```

## Current step

Step 14 is done (2026-11-15): PostHog's docs (`posthog-docs`, 673 chunks) and product engineering essays (`posthog-product-engineers`, 827 chunks) sit on a new `posthog` shelf with the tool `search_posthog_knowledge`, so the server lists seven tools. They got a shelf of their own after two trials on the product shelf crowded out the books. Eval recall@5 is 202/204 hybrid and 201/204 vector (posthog 16/16), and the snapshot diff kept all 227 guarded queries identical. Master copies are in `~/Downloads/courses/Product Engineer/PostHog/`, `plans/261115-2012-import-posthog/instructions.md` rebuilds them, and the backup is `data/db/books.sqlite.bak-261115-posthog`. Step 13 is done (2026-11-15): the Maven course AI Evals For Engineers & PMs (Hamel Husain and Shreya Shankar, July-August 2025 cohort, copyrighted, local use only) joined the `ai` shelf as four sources, `ai-evals-course-reader` (156 chunks), `ai-evals-course-lectures` (168), `ai-evals-course-slides` (200) and `ai-evals-course-sessions` (459), from master copies in `~/Downloads/courses/Product Engineer/`, and `plans/261115-1803-import-ai-evals-course/instructions.md` rebuilds them. Eval recall@5 is 186/188 hybrid and 185/188 vector (ai 54/54), the `ai` shelf is now guarded by `src/snapshot.ts` with 10 guard queries, and the diff kept the product, system-design and typescript results except one hybrid rank swap. The snapshots are `before-evals` and `after-evals`, and the database backup is `data/db/books.sqlite.bak-261115-evals`. The owner chose on 2026-11-15 to commit the step's edits (`src/shelves.ts`, `src/server.ts`, `src/snapshot.ts`, `eval/`, this file and the plan), and the course text stays in `data/`, outside git. The live check in a fresh session is still open. Step 12 is done (2026-11-14): six more sources joined the `typescript` shelf, five sets of official free web pages (`web-dev` 14 pages, `mdn-web-docs` 8, `chrome-for-developers` 5, `react-dev` 5, `owasp-cheat-sheets` 3, CC BY or CC BY-SA, fetched 2026-11-14) and the public slides of a Frontend Masters course (`fem-frontend-system-design`, 276 slides, copyrighted, local use only, slides and not a book), from master copies in `~/Downloads/courses/Frontend/Web Platform Docs/`, and `plans/261114-2029-import-web-docs/instructions.md` rebuilds each RAG copy. They cover what the frontend books lack: Web Workers, virtualization, the browser rendering pipeline, field data and CLS, memory leaks, client storage, fonts and images, security, and current React. Eval recall@5 is 152/154 hybrid and 151/154 vector (typescript 78/78 and 77/78, older shelves unchanged), after the owner agreed on 2026-11-14 to relabel the older CSP question to the OWASP cheat sheet, which now answers it, and the snapshot diff kept the vector results of all 70 product and system-design queries identical and changed 2 hybrid top-5 orders there. The snapshots are `before-webdocs` and `after-webdocs`, and the database backup is `data/db/books.sqlite.bak-261114-webdocs`. The live check in a fresh session is still open, and a session that was running during the import must reconnect `product-books` with `/mcp` before the new slugs work. Step 11 is done (2026-10-20): six frontend sources joined the `typescript` shelf (`advanced-react`, `web-performance-fundamentals`, `building-large-scale-web-apps`, `building-micro-frontends`, `frontend-system-design-essentials` and `frontend-system-design-essentials-videos`), from master copies in `~/Downloads/courses/Frontend/`, and `plans/261019-2138-import-frontend-books/instructions.md` rebuilds each one. Eval recall@5 is 134/136 hybrid and 133/136 vector (typescript 60/60 and 59/60), and the snapshot diff kept the vector results of all 85 guarded queries identical and changed one hybrid top-5 order. The live check in a fresh session is still open. Steps 9 and 10 are done (2026-10-18): an `ai` shelf (`search_ai_knowledge`) holds `the-ai-playbook` and `ai-engineering`, and an `inventory-pricing` shelf (`search_inventory_pricing_knowledge`) holds `inventory-optimization` and `pricing-and-revenue-optimization`. Their master copies are per-section Markdown with images in `~/Downloads/courses/Inventory/`, made with the user skill `epub-to-markdown`, and `plans/261018-2201-import-four-books/instructions.md` rebuilds each book's RAG copy. Eval recall@5 is 74/76 in both modes (ai 20/20, inventory-pricing 20/20, older shelves unchanged), and the snapshot diff kept vector results identical and only reordered 4 of 70 hybrid top-5 lists. A `typescript` shelf (`search_typescript_knowledge`) holds `nodejs-design-patterns`, `the-conscious-node` and `frontend-architecture-for-design-systems` (2026-10-15); the second file is a chapter summary with quizzes, not the real book. Step 8 (the Grokking course shelf, `search_grokking_knowledge`) is done: recall@5 34/36 in both modes (product 9/10, system-design 9/10, grokking 16/16), and `src/snapshot.ts` showed the older shelves unchanged except one swap of ranks 1 and 2 in 1 of 70 queries. Step 7 (system design shelf, five books, `search_system_design_knowledge`) is done. Step 6 (publish) is mostly done: the repo is public at https://github.com/Thav0/books-mcp with a README and an MIT license, and only the `v0.1.0` tag is open. Steps 0-4 are done, step 5 moved out of this repo: skills are written in the projects that consume the tool, never here. The MCP server is registered at user scope, so any Claude Code session on this machine gets the six search tools at start (`search_product_knowledge`, `search_system_design_knowledge`, `search_grokking_knowledge`, `search_typescript_knowledge`, `search_ai_knowledge`, `search_inventory_pricing_knowledge`), no daemon needed (`claude mcp get product-books` shows scope and status). Before adding a source, run `node src/snapshot.ts save before`, and diff after it (see step 8 in plan.md).

## Skills worth using here

- None for authoring. Skills grounded in the books are created in the consuming project, not in this repo, so do not scaffold `.claude/skills/` here.
- `tlc-plan` only if a step's criterion feels vague and needs rewriting as observable checks. Skip `tlc-discover`, `tlc-implement`, `tlc-spec-*`, they add ceremony this repo does not need.
