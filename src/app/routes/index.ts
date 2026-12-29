// Every route of the API, one file for each group.
import type { Hono } from "hono";
import type { AppContext } from "../context.ts";
import { registerConnectRoutes } from "./connect.ts";
import { registerJobRoutes } from "./jobs.ts";
import { registerLibraryRoutes } from "./library.ts";
import { registerOperationRoutes } from "./operations.ts";
import { registerQualityRoutes } from "./quality.ts";
import { registerSystemRoutes } from "./system.ts";
import { registerUploadRoutes } from "./uploads.ts";

export function registerRoutes(api: Hono, ctx: AppContext): void {
  registerSystemRoutes(api, ctx);
  registerLibraryRoutes(api, ctx);
  registerUploadRoutes(api, ctx);
  registerJobRoutes(api, ctx);
  registerQualityRoutes(api, ctx);
  registerConnectRoutes(api, ctx);
  registerOperationRoutes(api, ctx);
}
