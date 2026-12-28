// The entry that an AI client starts. It only starts the server, with no check of its own path: a server that
// does not start would take the tools from every session on the machine. The logic is in src/mcp.ts.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createLibraryServer } from "./mcp.ts";

serveStdio(createLibraryServer);
