// The navigation with its badges, and two lines about the library and the model under it.
import type { ReactNode } from "react";
import type { AppInfo, ConnectInfo, LibrarySummary } from "../../../src/app/contract.ts";
import { Icon, Query, type IconName } from "../kit/index.tsx";
import { formatNumber, indexLine } from "../lib/format.ts";
import { href, useApi, useConnection, type ViewName } from "../state.ts";

const NAV: { view: ViewName; label: string; icon: IconName }[] = [
  { view: "library", label: "Library", icon: "library" },
  { view: "imports", label: "Imports", icon: "imports" },
  { view: "search", label: "Search", icon: "search" },
  { view: "quality", label: "Quality", icon: "quality" },
  { view: "connect", label: "Connect", icon: "connect" },
  { view: "activity", label: "Activity", icon: "activity" },
  { view: "settings", label: "Settings", icon: "settings" },
];

// A dot is a colour and nothing else to the eye, so it carries words for a screen reader and a tooltip.
function Dot({ tone, words }: { tone: "ok" | "warn"; words: string }) {
  return (
    <span title={words}>
      <span className="dot shell-dot" data-tone={tone} aria-hidden="true" />
      <span className="shell-hidden-words">, {words}</span>
    </span>
  );
}

function useBadges(): Partial<Record<ViewName, ReactNode>> {
  const library = useApi<LibrarySummary>("/api/library").data;
  // A client calls the server from another process, which no event tells about, so it is asked again.
  const connect = useApi<ConnectInfo>("/api/connect", { refetchMs: 60_000 }).data;
  const badges: Partial<Record<ViewName, ReactNode>> = {};
  if (library && library.jobsActive > 0) {
    badges.imports = (
      <span className="nav-badge">
        {formatNumber(library.jobsActive)}
        <span className="shell-hidden-words"> {library.jobsActive === 1 ? "job runs or waits" : "jobs run or wait"}</span>
      </span>
    );
  }
  if (library && library.jobsInReview > 0) badges.quality = <Dot tone="warn" words="a job waits for review" />;
  if (connect && connect.callsLastDay > 0) badges.connect = <Dot tone="ok" words="a client called in the last 24 hours" />;
  return badges;
}

function Footer() {
  const library = useApi<LibrarySummary>("/api/library");
  const app = useApi<AppInfo>("/api/app");
  const reconnecting = useConnection() === "reconnecting";
  return (
    <div className="sidebar-foot">
      <Query query={library}>
        {(summary) => (
          <div>
            <span className="dot" data-tone={summary.indexState === "current" ? "ok" : "warn"} aria-hidden="true" />
            <span className="shell-foot-text">{indexLine(summary)}</span>
          </div>
        )}
      </Query>
      <Query query={app}>
        {({ model }) => (
          <div>
            <span className="shell-foot-text">{model ? `Model: ${model.model} (${model.dtype})` : "Model: none yet"}</span>
          </div>
        )}
      </Query>
      <div role="status">
        {reconnecting && (
          <>
            <Icon name="run" />
            <span>Reconnecting</span>
          </>
        )}
      </div>
    </div>
  );
}

export function Sidebar({ view }: { view: ViewName }) {
  const badges = useBadges();
  // A source is opened from the library, so the library stays marked there.
  const current = view === "item" ? "library" : view;
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
            <path d="M5 4v16M10 4v16M14.5 5l4.5 15" />
          </svg>
        </span>
        <span>books-mcp</span>
      </div>
      <nav className="nav" aria-label="Main">
        {NAV.map((entry) => (
          <a key={entry.view} href={href(entry.view)} aria-current={entry.view === current ? "page" : undefined}>
            <Icon name={entry.icon} />
            <span className="nav-label">{entry.label}</span>
            {badges[entry.view]}
          </a>
        ))}
      </nav>
      <Footer />
    </aside>
  );
}
