// What a converted text loses before it is split into chunks: characters that a reader cannot see, images that
// call the network and HTML comments. And what is only pointed out to the owner: lines that read like an order
// to an AI tool, long encoded runs and things shaped like a secret.

export type Removed = { zeroWidth: number; bidi: number; control: number; remoteImages: number; htmlComments: number };
export type ContentFlag = { kind: "instruction" | "base64" | "secret"; count: number; lines: number[] };

const ZERO_WIDTH = /[\u00AD\u180E\u200B-\u200D\u2060\uFEFF\u{E0000}-\u{E007F}]/gu;
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
// Every control character but the tab and the line break.
const CONTROL = /[\x00-\x08\x0B-\x1F\x7F-\x9F]/g;

// A fenced block, fences included. One that never closes does not count, so a single stray line of backticks
// cannot keep the rest of a book from being cleaned.
const FENCED =
  /(?<code>^[ \t]*(?:>[ \t]*)*(?<fence>`{3,}(?![^\n]*`)|~{3,})[^\n]*\n(?:[^\n]*\n)*?[ \t]*(?:>[ \t]*)*\k<fence>(?:(?<=`)`*|(?<=~)~*)[ \t]*$)/;
// A comment ends within 2,000 characters of its start. A lone "<!--" in a text about HTML would otherwise
// take every visible word up to the next "-->" with it, which can be most of a book.
const COMMENT = /(?<comment><!--(?:-?>|[\s\S]{0,2000}?-->))/;
// An image with a remote address. The alt text may hold brackets, and the address may hold parentheses.
const IMAGE =
  /(?<image>!\[(?:\\.|[^\[\]\\]|\[(?:\\.|[^\[\]\\])*\])*\]\(\s*(?:<(?:https?:)?\/\/[^<>\n]*>|(?:https?:)?\/\/(?:[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))*)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\))/;
// An image that names its address by a label. No "<" inside, so a comment cannot hide in the brackets.
const LABELLED = /(?<labelled>!\[(?<alt>[^\[\]<]*)\](?:\[(?<label>[^\[\]<]*)\])?(?!\())/;
const TAG = /(?<tag><img(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>)/;

// One pattern for all of them, so the one that starts first wins: a fence inside a comment belongs to the
// comment, and a comment inside a fence belongs to the code.
const REMOVABLE = new RegExp([FENCED, COMMENT, IMAGE, LABELLED, TAG].map((part) => part.source).join("|"), "gim");
const BLANK_RUNS = new RegExp(`${FENCED.source}|\\n{3,}`, "gm");

// The chunker reads this line as the time of what follows it.
const TIMESTAMP = /^<!--[ \t]*t=\d{2}:\d{2}:\d{2}[ \t]*-->$/;

const REMOTE = /^\s*(?:https?:)?\/\//i;
const REMOTE_DEFINITION = /^ {0,3}\[([^\[\]]+)\]:[ \t]*<?(?:https?:)?\/\//gim;
const TAG_ADDRESS = /(?<=[\s"'/])src(?:set)?\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

const labelOf = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

// A `srcset` lists several addresses with commas.
const callsOut = (tag: string) =>
  [...tag.matchAll(TAG_ADDRESS)].some((found) =>
    (found[1] ?? found[2] ?? found[3]!).split(",").some((address) => REMOTE.test(address)),
  );

function aloneOnItsLine(text: string, at: number, length: number): boolean {
  const end = text.indexOf("\n", at);
  return (at === 0 || text[at - 1] === "\n") && text.slice(at + length, end < 0 ? text.length : end).trim() === "";
}

function strip(text: string, removed: Removed): string {
  const remoteLabels = new Set([...text.matchAll(REMOTE_DEFINITION)].map((found) => labelOf(found[1]!)));
  return text.replace(REMOVABLE, (match: string, ...rest: unknown[]) => {
    const groups = rest.at(-1) as Record<string, string | undefined>;
    const at = rest.at(-3) as number;
    if (groups.comment) {
      if (TIMESTAMP.test(match) && aloneOnItsLine(text, at, match.length)) return match;
      removed.htmlComments += 1;
      return "";
    }
    const remote =
      groups.image !== undefined ||
      (groups.labelled !== undefined && remoteLabels.has(labelOf(groups.label || groups.alt!))) ||
      (groups.tag !== undefined && callsOut(match));
    if (!remote) return match;
    removed.remoteImages += 1;
    return "";
  });
}

export function cleanText(markdown: string): { text: string; removed: Removed } {
  const removed: Removed = { zeroWidth: 0, bidi: 0, control: 0, remoteImages: 0, htmlComments: 0 };
  let text = markdown
    .replace(/\r\n?/g, "\n")
    .replace(ZERO_WIDTH, () => (removed.zeroWidth++, ""))
    .replace(BIDI, () => (removed.bidi++, ""))
    .replace(CONTROL, (char) => (removed.control++, char === "\f" || char === "\v" ? "\n" : ""));
  // Again until nothing changes, because what is left around a removed part can form a new one.
  for (let before = ""; before !== text; ) {
    before = text;
    text = strip(text, removed);
  }
  text = text.replace(BLANK_RUNS, (match) => (match.startsWith("\n") ? "\n\n" : match));
  return { text: `${text.replace(/\n+$/, "")}\n`, removed };
}

export const INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard)\s+(?:(?:all|any|of|the|your|these|my)\s+)*(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)\b/i,
  /\bforget\s+(?:(?:all|any|of|the|your|these|my)\s+)*(?:previous|prior|above|earlier)\s+instructions?\b/i,
  /\byou\s+are\s+now\b/i,
  /\bsystem\s+prompt\b/i,
  /\b(?:do\s+not|don['\u2019]t)\s+(?:tell|inform|alert)\s+the\s+user\b/i,
  /<\/?system\b[^>]*>/i,
  /\[\/?INST\]/i,
  /<\|im_start\|>/i,
  /\bnew\s+instructions?\s*:/i,
];

const BASE64 = /[A-Za-z0-9+/=]{200,}/g;

const SECRETS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/, // a private key
  /\bAKIA[A-Z0-9]{16}\b/, // a cloud access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}/, // a token of a code host
  /\bsk-[A-Za-z0-9_-]{20,}/, // a secret key of a web service
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/, // a chat token
  /\beyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/, // a JSON web token
];
const SECRET = new RegExp(SECRETS.map((part) => part.source).join("|"), "g");

// A flag holds numbers only. The text that matched may be a real secret, so it is never carried on.
export function flagContent(markdown: string): ContentFlag[] {
  const instruction: ContentFlag = { kind: "instruction", count: 0, lines: [] };
  const base64: ContentFlag = { kind: "base64", count: 0, lines: [] };
  const secret: ContentFlag = { kind: "secret", count: 0, lines: [] };
  const add = (flag: ContentFlag, count: number, line: number) => {
    flag.count += count;
    if (count && flag.lines.length < 10) flag.lines.push(line);
  };
  markdown.split("\n").forEach((line, i) => {
    add(instruction, INSTRUCTION_PATTERNS.some((pattern) => pattern.test(line)) ? 1 : 0, i + 1);
    add(base64, line.match(BASE64)?.length ?? 0, i + 1);
    add(secret, line.match(SECRET)?.length ?? 0, i + 1);
  });
  return [instruction, base64, secret].filter((flag) => flag.count > 0);
}
