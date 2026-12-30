// The drawings of the screen, as inline SVG in one style (24 px grid, a stroke of 2, round ends), and the drawing
// that each status tone uses.
import type { ReactNode } from "react";

export type Tone = "ok" | "warn" | "crit" | "run" | "idle" | "info";

export type IconName =
  | "book"
  | "course"
  | "web"
  | "audio"
  | "notes"
  | "lock"
  | "check"
  | "warn"
  | "fail"
  | "run"
  | "wait"
  | "info"
  | "plus"
  | "copy"
  | "search"
  | "drop"
  | "arrow-up"
  | "arrow-down"
  | "flat"
  | "more"
  | "close"
  | "play"
  | "undo"
  | "library"
  | "imports"
  | "quality"
  | "connect"
  | "activity"
  | "settings"
  | "sun"
  | "moon"
  | "external";

export const TONE_ICON: Record<Tone, IconName> = { ok: "check", warn: "warn", crit: "fail", run: "run", idle: "wait", info: "info" };

const PATHS: Record<IconName, ReactNode> = {
  book: <path d="M4 19.5V5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5 2.5 2.5 0 0 1 6.5 16H20" />,
  course: <path d="M22 9 12 4 2 9l10 5 10-5zM6 11v5c3 3 9 3 12 0v-5" />,
  web: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z" />
    </>
  ),
  audio: <path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4" />,
  notes: <path d="M6 3h8l5 5v13H6V3zM14 3v5h5M9 13h7M9 17h5" />,
  lock: (
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ),
  check: <path d="M4 12.5l5 5L20 6.5" />,
  warn: <path d="M12 3 2 20h20L12 3zM12 10v4M12 17.2v.1" />,
  fail: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M15 9l-6 6M9 9l6 6" />
    </>
  ),
  run: <path d="M21 12a9 9 0 1 1-2.7-6.4M20 3v4.5h-4.5" />,
  wait: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 7.8v.1" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a1 1 0 0 1 1-1h10" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4" />
    </>
  ),
  drop: <path d="M12 3v12M7 10l5 5 5-5M4 16v4h16v-4" />,
  "arrow-up": <path d="M12 19V5M6 11l6-6 6 6" />,
  "arrow-down": <path d="M12 5v14M6 13l6 6 6-6" />,
  flat: <path d="M5 12h14" />,
  more: <path d="M5 12h.1M12 12h.1M19 12h.1" strokeWidth={3} />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  play: <path d="M7 4l13 8-13 8V4z" />,
  undo: <path d="M9 6 4 11l5 5M4 11h11a5 5 0 0 1 0 10h-3" />,
  library: <path d="M5 4v16M10 4v16M14.5 5l4.5 15" />,
  imports: <path d="M4 13l2.5-8h11L20 13v6H4v-6zM4 13h5l1 2.5h4l1-2.5h5" />,
  quality: <path d="M12 3l8 3v5.5c0 5-3.5 8.5-8 9.5-4.5-1-8-4.5-8-9.5V6l8-3zM8.5 12l2.5 2.5 4.5-5" />,
  connect: <path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8zM12 17v4" />,
  activity: <path d="M3 12h4l3-8 4 16 3-8h4" />,
  settings: (
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  moon: <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" />,
  external: <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
};

export function Icon({ name, size = 16, title }: { name: IconName; size?: number; title?: string }): ReactNode {
  return (
    <svg
      className="icon"
      data-icon={name}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      {title ? <title>{title}</title> : null}
      {PATHS[name]}
    </svg>
  );
}
