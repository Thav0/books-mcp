// The small parts: status, buttons, the frame of a screen, cards, tabs, bars of progress and the three states of
// one request.
import type { UseQueryResult } from "@tanstack/react-query";
import { useEffect, useRef, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { Icon, TONE_ICON, type IconName, type Tone } from "./icons.tsx";
import { count } from "./numbers.ts";

// A status with an icon and a word, never a colour alone. The icon follows the tone unless one is given.
export function Badge({ tone, icon, children }: { tone: Tone; icon?: IconName; children: ReactNode }): ReactNode {
  return (
    <span className="badge" data-tone={tone}>
      <Icon name={icon ?? TONE_ICON[tone]} />
      <span>{children}</span>
    </span>
  );
}

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "ghost" | "danger";
  small?: boolean;
  busy?: boolean; // shows that the action runs and refuses a second press
  icon?: IconName;
};

export function Button({ variant = "default", small, busy, icon, className, disabled, children, ...rest }: ButtonProps): ReactNode {
  const classes = ["btn", variant === "default" ? "" : `btn-${variant}`, small ? "btn-s" : "", className ?? ""].filter(Boolean).join(" ");
  const shown = busy ? "run" : icon;
  return (
    <button type="button" {...rest} className={classes} disabled={busy || disabled} aria-busy={busy || undefined}>
      {shown ? <Icon name={shown} /> : null}
      {children}
    </button>
  );
}

// The frame of a screen: its title (also the title of the tab), the teaching hint under it, and its main actions.
export function Page({ title, hint, actions, children }: { title: string; hint?: ReactNode; actions?: ReactNode; children: ReactNode }): ReactNode {
  useEffect(() => {
    document.title = `${title} · books-mcp`;
  }, [title]);
  return (
    <div className="page">
      <div className="page-intro">
        <div className="page-head">
          <h1 className="page-title">{title}</h1>
          {actions ? <div className="row">{actions}</div> : null}
        </div>
        {hint ? <div className="hint">{hint}</div> : null}
      </div>
      {children}
    </div>
  );
}

export function Card({ title, actions, foot, flush, children }: { title?: ReactNode; actions?: ReactNode; foot?: ReactNode; flush?: boolean; children: ReactNode }): ReactNode {
  return (
    <section className="card">
      {title || actions ? (
        <div className="card-head">
          {title ? <h2>{title}</h2> : null}
          {actions ? <div className="row end">{actions}</div> : null}
        </div>
      ) : null}
      {children === null || children === undefined || children === false ? null : <div className={flush ? "card-body card-flush" : "card-body"}>{children}</div>}
      {foot ? <div className="card-foot">{foot}</div> : null}
    </section>
  );
}

const DELTA_ICON = { up: "arrow-up", down: "arrow-down", flat: "flat" } as const;

export function Stat({ label, value, note, delta }: { label: string; value: ReactNode; note?: ReactNode; delta?: { dir: "up" | "down" | "flat"; text: string } }): ReactNode {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {delta ? (
        <div className="stat-delta" data-dir={delta.dir}>
          <Icon name={DELTA_ICON[delta.dir]} size={13} />
          <span>{delta.text}</span>
        </div>
      ) : null}
      {note ? <div className="help">{note}</div> : null}
    </div>
  );
}

// Tabs with the arrow keys, Home and End. The parent holds which one is open, usually from the address.
export function Tabs<T extends string>({ label, items, value, onChange }: { label: string; items: { id: T; label: string; count?: number }[]; value: T; onChange(id: T): void }): ReactNode {
  const list = useRef<HTMLDivElement>(null);
  // One tab is always reachable with Tab, even when the address names a tab that is not in the list.
  const stop = items.some((item) => item.id === value) ? value : items[0]?.id;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const tabs = [...(list.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const at = tabs.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const last = tabs.length - 1;
    const moves: Record<string, number> = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].focus();
    onChange(items[next].id);
  }

  return (
    <div className="tabs" role="tablist" aria-label={label} ref={list} onKeyDown={onKeyDown}>
      {items.map((item) => (
        <button key={item.id} type="button" role="tab" className="tab" aria-selected={item.id === value} tabIndex={item.id === stop ? 0 : -1} onClick={() => onChange(item.id)}>
          {item.label}
          {item.count === undefined ? null : <span className="pill">{count(item.count)}</span>}
        </button>
      ))}
    </div>
  );
}

export function Seg<T extends string>({ label, items, value, onChange }: { label: string; items: { id: T; label: string }[]; value: T; onChange(id: T): void }): ReactNode {
  return (
    <div className="seg" role="group" aria-label={label}>
      {items.map((item) => (
        <button key={item.id} type="button" className="seg-item" aria-pressed={item.id === value} onClick={() => onChange(item.id)}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

const share = (value: number, max: number) => (max > 0 ? Math.min(1, Math.max(0, value / max)) : 0);

// With no value the bar shows that work goes on without a known end. With a value and no max it is a percentage.
export function Progress({ label, value, max = 100 }: { label: string; value?: number; max?: number }): ReactNode {
  const known = value !== undefined;
  return (
    <div
      className="progress"
      role="progressbar"
      aria-label={label}
      aria-valuemin={known ? 0 : undefined}
      aria-valuemax={known ? max : undefined}
      aria-valuenow={known ? Math.min(max, Math.max(0, value)) : undefined}
      data-indeterminate={known ? undefined : true}
    >
      <span className="progress-bar" style={known ? { width: `${share(value, max) * 100}%` } : undefined} />
    </div>
  );
}

// "1,280 of 4,096 characters" with a bar that turns to the warning tone near its end.
export function Meter({ label, value, max, unit }: { label: string; value: number; max: number; unit: string }): ReactNode {
  const text = `${count(value)} of ${count(max)} ${unit}`;
  const near = share(value, max) >= 0.9;
  const word = value > max ? "over the limit" : "near the limit";
  return (
    <div className="meter" data-tone={near ? "warn" : undefined}>
      <div
        className="progress"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Math.min(max, Math.max(0, value))}
        aria-valuetext={near ? `${text}, ${word}` : text}
      >
        <span className="progress-bar" style={{ width: `${share(value, max) * 100}%` }} />
      </div>
      <span className="meter-text">
        {near ? <Icon name="warn" size={13} /> : null}
        {near ? `${text}, ${word}` : text}
      </span>
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }): ReactNode {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children ? <div>{children}</div> : null}
      {action ? <div className="row">{action}</div> : null}
    </div>
  );
}

// It carries aria-busy="true", which is also how the checks know that a screen still loads.
export function Loading({ label }: { label?: string }): ReactNode {
  return (
    <div className="loading" aria-busy="true">
      <Icon name="run" />
      <span>{label ?? "Loading"}</span>
    </div>
  );
}

// The sentence of a failed request, its detail lines folded away, and a button that tries again.
export function Failed({ error, retry }: { error: unknown; retry?: () => void }): ReactNode {
  const message = error instanceof Error ? error.message : String(error);
  const detail = (error as { detail?: unknown } | null | undefined)?.detail;
  const lines = Array.isArray(detail) ? detail.map(String) : [];
  return (
    <div className="banner failed" data-tone="crit" role="alert">
      <Icon name="fail" />
      <div className="col grow">
        <div>{message}</div>
        {lines.length ? (
          <details>
            <summary>Details</summary>
            <ul>
              {lines.map((line, at) => (
                <li key={at}>{line}</li>
              ))}
            </ul>
          </details>
        ) : null}
        {retry ? (
          <div>
            <Button small icon="undo" onClick={retry}>
              Try again
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// The three states of one request: loading, failed with a retry, or its data.
export function Query<T>({ query, children }: { query: UseQueryResult<T>; children(data: T): ReactNode }): ReactNode {
  // A query that asks nothing (a null path) stays pending for ever, so a "Loading" line would never leave.
  if (query.isPending) return query.fetchStatus === "idle" ? null : <Loading />;
  if (query.isError) return <Failed error={query.error} retry={() => void query.refetch()} />;
  return children(query.data);
}
