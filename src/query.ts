import { booksOf, readCatalog } from "./catalog.ts";
import { openDatabase } from "./db.ts";
import { formatHit, searchHybrid, searchVector } from "./search.ts";

const [question, scope] = process.argv.slice(2);
if (!question) throw new Error('usage: MODE=vector|hybrid node src/query.ts "question" [shelf or book]');

const db = openDatabase({ readOnly: true });
const catalog = readCatalog(db);
// The optional second argument is a shelf (product, system-design) or one book slug.
const isShelf = catalog.shelves.some((shelf) => shelf.id === scope);
const books = !scope ? undefined : isShelf ? booksOf(catalog, scope) : [scope];
const search = process.env.MODE === "vector" ? searchVector : searchHybrid;
for (const hit of await search(db, question, 5, books)) {
  console.log(formatHit(hit) + "\n");
}
