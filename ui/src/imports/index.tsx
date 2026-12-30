// The import flow: every job (#/imports), the dropped files (#/imports/new) and one job (#/imports/<id>).
import type { Route } from "../state.ts";
import { JobPage } from "./job.tsx";
import { JobList } from "./list.tsx";
import { NewImport } from "./new.tsx";
import "./imports.css";

export default function ImportsView({ route }: { route: Route }) {
  const [first] = route.path;
  if (!first) return <JobList />;
  if (first === "new") return <NewImport />;
  return <JobPage key={first} id={first} />;
}
