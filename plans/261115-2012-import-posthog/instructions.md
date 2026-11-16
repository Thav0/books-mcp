# Import PostHog's docs and product engineering articles

Status: done on 2026-11-15, and the results are plan step 14 in `plans/260915-2036-product-books-rag/plan.md`. The backup of the database from before this import is `data/db/books.sqlite.bak-261115-posthog`, and the snapshots are `before-posthog` and `after-posthog-final`.

Adds two sources from the public repo of PostHog's website (github.com/PostHog/posthog.com, folder `contents/`), fetched on 2026-11-15:

| slug | shelf and tool | source | pages | chunks |
| --- | --- | --- | --- | --- |
| `posthog-docs` | `posthog` (new), `search_posthog_knowledge` (new) | the docs on product analytics, experiments and feature flags, plus cohorts, events, actions and session replay | 54 | 673 |
| `posthog-product-engineers` | `posthog` (new), `search_posthog_knowledge` (new) | the 35 Product Engineers essays, 6 pages on what a product engineer is, and 36 Product for Engineers newsletter posts | 77 | 827 |

Both sources have a shelf of their own, for the reason of Grokking in step 8, after two trials on the product shelf. With both there, the docs' short chunks (171 tokens on average) took rank 1 for "weekly touchpoints with customers" and for "what is the one metric that matters". With only the essays there, their question-like titles ("How to uncover your users' real problems") took nearly every top 5 of lesson-style product questions, and a book passage showed up in one of seven. On their own shelf the product shelf keeps exactly its old results, and PostHog answers through its own tool.

## How the master copies were made

The master copies are in `~/Downloads/courses/Product Engineer/PostHog/`, in `docs/` and `essays/`, one Markdown file per page. Each file starts with `# <title>`, then a line `Source: https://posthog.com/<path> (fetched 2026-11-15)`, then the body. The converter, the selection list, the verifier, the golden source and the build script are in `~/Downloads/courses/Product Engineer/PostHog build files/`.

- A shallow sparse clone took only the needed folders. The converter strips frontmatter, imports, images, videos and UI components, keeps the text of callouts, tabs and details blocks (a heading inside one becomes bold), keeps fenced code and tables, keeps link text without the address, and turns dashes into hyphens.
- Snippet components that pull text from other files were inlined where they teach something: 22 snippet files on the identify, person properties, group analytics, experiment exposures, flag testing and capture events pages, keeping their prose once and one JavaScript example. Left out: the installation-platform, Slack and billing-template snippets and 28 per-language duplicates.
- Word coverage against the page bodies is 99.7% or more on every page. The capture events page is 97.6%, the tab labels of the dropped language panels. The path cleaning page is left out, because it is only a component.
- Newsletter posts about hiring, careers, founders, marketing, culture, team process and pure engineering practice are left out (46 of 82), and the posts on pricing, vibe designing and AI writing code are kept.
- 14 pages had an empty intro, so their `Source:` line formed a chunk of its own that took top-5 places. That line now sits under the page's first section heading.
- One upstream fault was fixed by hand: the cutting costs page repeats its SQL with a stray indented fence inside, which left an odd number of fence lines. That one line was deleted, because the build's awk carries its fence flag into the next file and would have hidden every later page title.

## Rebuild the RAG copies

```bash
cd ~/Documents/product-books-mcp
zsh "$HOME/Downloads/courses/Product Engineer/PostHog build files/build-and-embed.sh"
```

Check: the sizes are 507122 and 736456 bytes; `chunk.ts` prints `posthog-docs: 673 chunks, avg 173 tokens, max 800` and `posthog-product-engineers: 827 chunks, avg 211 tokens, max 798`; each row count equals its chunk count. With 6.7 GB of swap in use, each embed takes under two minutes.

## Golden questions, eval and snapshot diff

The 16 golden questions are in `golden.jsonl` next to this guide (8 per source).

```bash
node src/snapshot.ts save before-posthog   # run this BEFORE the build above, on the old database
grep -q 'delta method estimate the variance' eval/questions.jsonl || cat plans/261115-2012-import-posthog/golden.jsonl >> eval/questions.jsonl
node src/eval.ts
node src/snapshot.ts save after-posthog-final
node src/snapshot.ts diff before-posthog after-posthog-final
```

Check:
- The eval prints `vector: recall@5 = 201/204` and `hybrid: recall@5 = 202/204`, with `posthog 16/16` in both modes and every other shelf at its step 13 numbers, so only the known misses remain.
- The diff shows identical vector top-10 and hybrid top-5 results for all 227 guarded queries of product, system-design, typescript and ai.

## If something goes wrong

```bash
cp data/db/books.sqlite.bak-261115-posthog data/db/books.sqlite
git checkout src/shelves.ts src/server.ts eval/questions.jsonl
```

The two RAG copies stay in `data/markdown/` and `data/chunks/`, so delete those four files as well when PostHog should leave the library. A running Claude session must reconnect `product-books` with `/mcp` before it sees the new `search_posthog_knowledge` tool.
