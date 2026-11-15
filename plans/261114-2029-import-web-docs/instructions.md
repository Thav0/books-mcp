# Import official web docs and the Frontend Masters slides into the typescript shelf

Status: done on 2026-11-14, and the results (eval, snapshot diff, decisions) are plan step 12 in `plans/260915-2036-product-books-rag/plan.md`. The backup of the database from before this import is `data/db/books.sqlite.bak-261114-webdocs`, and the snapshots are `before-webdocs` and `after-webdocs` (the names `before` and `after` were already used by step 8).

Adds six sources to the `typescript` shelf, served by `search_typescript_knowledge`. They cover topics the frontend books of step 11 barely touch: Web Workers, virtualization mechanics, the browser rendering pipeline (event loop, frames, layout, paint, composite, layout thrashing), CLS and field data practice, memory leaks, client storage, fonts and images, security depth, and current React (the Compiler, transitions, Performance Tracks).

| slug | source | pages | license |
| --- | --- | --- | --- |
| `web-dev` | web.dev articles and Learn Performance pages | 14 | CC BY 4.0 |
| `mdn-web-docs` | MDN Web Docs | 8 | CC BY-SA 2.5 |
| `chrome-for-developers` | developer.chrome.com docs and one blog post | 5 | CC BY 4.0 |
| `react-dev` | react.dev docs and the React 19.3 release post | 5 | CC BY 4.0 |
| `owasp-cheat-sheets` | OWASP Cheat Sheet Series | 3 | CC BY-SA 4.0 |
| `fem-frontend-system-design` | Frontend Masters course slides, Frontend System Design Fundamentals (Evgenii Ray, 2024) | 276 slides in 8 sections | copyrighted, local use only |

The slides are not a book, so the listing line in `src/shelves.ts` says so. Three MDN pages moved since the first list was made, and the fetch followed the redirects: `Event_loop` is now `JavaScript/Reference/Execution_model` (title "JavaScript execution model"), `Performance/Critical_rendering_path` is now `Performance/Guides/Critical_rendering_path`, and the scroll anchoring guide is now `CSS/Guides/Scroll_anchoring/Overview`. Every other listed page answered with status 200. The 19.3 post was found by its link on `https://react.dev/blog`.

## How the master copies were made

The master copies are in `~/Downloads/courses/Frontend/Web Platform Docs/<slug>/`, one Markdown file per page, numbered in the order of the list. The scripts were throwaway and are not in this repo, so this is what they did, in case a page has to be redone:

- Fetch with `curl`, a generic browser user agent, one page at a time with a 1.5 second pause.
- Keep only the article body: `div.devsite-article-body` for web.dev and Chrome, `div.layout__body` for MDN, `article` for react.dev and `article.md-content__inner` for OWASP. The page title comes from the `<title>` tag on web.dev and Chrome, and from the `h1` elsewhere.
- Drop navigation, tables of contents, author lines, feedback boxes, buttons, images, videos, horizontal rules and custom widgets. A link keeps its text and loses its address. Figure captions stay as plain paragraphs.
- Drop the sections "See also", "Related" and "Specifications", and any heading with nothing under it. A heading inside a callout box (Note, Pitfall, Deep Dive) becomes bold text, so it does not break the heading path of the text after it.
- Code blocks become fenced blocks with their language. Tables become pipe tables. Everything else goes through `pandoc -t gfm`.
- Each file starts with `# <page title>`, then a line `Source: <url> (fetched 2026-11-14, <license>)`, then the body. The Source line stays in the RAG copy, so the first chunk of every page carries its address.
- The slides PDF was read page by page with pypdfium2. Sections start at the divider slides of the deck, slide titles became `##` headings, slides that only add lines to the previous one (build steps) kept just the new lines, and bare embed addresses and slide numbers were dropped. The Course Plan slide and the last slide (a Bonus Section announcement) are their own files, `02-course-plan.md` and `10-bonus-section.md`, and the build below leaves them out, because a table of contents and a one line slide only add noise to search.
- The text of each page is kept as the site wrote it, so some pages contain dash characters.

## Rebuild the RAG copies

Run from the repo folder. The awk is the one of step 11: it joins the page files with a blank line between them, and puts a space in front of a `#` line inside a code fence, because `chunk.ts` reads any line that starts with `# ` as a heading, even inside a fence.

```bash
cd ~/Documents/product-books-mcp
C="$HOME/Downloads/courses/Frontend/Web Platform Docs"
for slug in web-dev mdn-web-docs chrome-for-developers react-dev owasp-cheat-sheets; do
  awk 'FNR == 1 && NR > 1 { print "" }
    /^[ \t>]*```/ { fence = !fence }
    fence && /^#/ { $0 = " " $0 }
    { print }' "$C/$slug"/*.md > "data/markdown/$slug.md"
done
awk 'FNR == 1 && NR > 1 { print "" }
  /^[ \t>]*```/ { fence = !fence }
  fence && /^#/ { $0 = " " $0 }
  { print }' "$C/fem-frontend-system-design"/{01,0[3-9]}-*.md > data/markdown/fem-frontend-system-design.md
for slug in web-dev mdn-web-docs chrome-for-developers react-dev owasp-cheat-sheets fem-frontend-system-design; do
  wc -c < "data/markdown/$slug.md"
  node src/ingest/chunk.ts "$slug"
  node src/ingest/embed.ts "$slug"
done
```

Check, in the order of the loop:
- `wc -c` prints 212887, 157422, 138648, 78006, 93881 and 51464.
- `chunk.ts` prints `web-dev: 179 chunks, avg 287 tokens, max 796`, `mdn-web-docs: 134 chunks, avg 281 tokens, max 799`, `chrome-for-developers: 160 chunks, avg 206 tokens, max 789`, `react-dev: 65 chunks, avg 278 tokens, max 796`, `owasp-cheat-sheets: 104 chunks, avg 215 tokens, max 782` and `fem-frontend-system-design: 90 chunks, avg 134 tokens, max 795`.
- Each `embed.ts` ends with the same chunk count, and each source takes well under 2 minutes.

## Golden questions, eval and snapshot diff

The 18 golden questions (3 per source, questions and page titles only) are already in `eval/questions.jsonl`, which now has 154 lines.

```bash
node src/snapshot.ts save before-webdocs   # run this BEFORE the build above, on the old database
node src/eval.ts
node src/snapshot.ts save after-webdocs
node src/snapshot.ts diff before-webdocs after-webdocs
```

## If something goes wrong

This puts the backup back over the database, which removes the six sources and leaves every older shelf as it was. The second command undoes the shelf and server edits, and the third undoes the golden questions.

```bash
cp data/db/books.sqlite.bak-261114-webdocs data/db/books.sqlite
git checkout src/shelves.ts src/server.ts
git checkout eval/questions.jsonl
```

A running Claude session keeps the shelf list it loaded at start, so after the import it must reconnect the server with `/mcp` before `search_typescript_knowledge` can search the six new slugs.
