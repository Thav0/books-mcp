// The files of the screen. A file is served only when its real path is inside the site folder, and a path
// without an extension gets index.html, because the screen has its own router.
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import type { Context } from "hono";

const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

const BUILT_IN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>books-mcp app</title>
</head>
<body>
<h1>books-mcp app</h1>
<p>The app server is running on this machine. The screen is not built yet.</p>
</body>
</html>
`;

// The path of the address with its escapes read, or null when an escape is broken.
function pathOf(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
}

// The file that a name points to inside the folder, or null. The check uses real paths, so neither `..` nor a
// link inside the folder reaches a file outside of it.
async function fileIn(folder: string, name: string): Promise<string | null> {
  try {
    const root = await realpath(folder);
    const file = await realpath(join(root, name));
    const inside = relative(root, file);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
    return (await stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}

function answer(body: string | Uint8Array<ArrayBuffer>, type: string, status = 200, page = false): Response {
  const headers: Record<string, string> = { "content-security-policy": POLICY, "content-type": type };
  // A page names the files of the screen, so a new screen has to reach an open tab.
  if (page) headers["cache-control"] = "no-cache";
  return new Response(body, { status, headers });
}

export function staticHandler(siteDir: string): (c: Context) => Promise<Response> {
  return async (c) => {
    const name = pathOf(c.req.url);
    const page = name !== null && (extname(name) === "" || name === "/index.html");
    const file = name === null ? null : await fileIn(siteDir, page ? "index.html" : name);
    if (file) {
      const type = TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
      return answer(new Uint8Array(await readFile(file)), type, 200, page);
    }
    // Only a folder without index.html gives no file for a page.
    if (page) return answer(BUILT_IN_PAGE, TYPES[".html"]!, 200, true);
    return answer("Not found.", "text/plain; charset=utf-8", 404);
  };
}
