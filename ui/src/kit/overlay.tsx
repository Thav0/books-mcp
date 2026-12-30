// The parts that lie over a page: the drawer at the side and the short messages in the corner.
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./basics.tsx";
import { Icon, TONE_ICON, type Tone } from "./icons.tsx";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

// A panel at the side. It takes the focus, keeps it inside, closes with Escape and gives the focus back. The page
// behind it is stopped from scrolling by a rule in kit.css that looks for the panel.
export function Drawer({ title, wide, onClose, foot, children }: { title: string; wide?: boolean; onClose(): void; foot?: ReactNode; children: ReactNode }): ReactNode {
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Read while rendering, so a control inside the drawer that takes the focus by itself is never taken for the opener.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    heading.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        close.current();
      }
      if (event.key !== "Tab" || !panel.current) return;
      const stops = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((stop) => stop.getClientRects().length > 0);
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const leaves = event.shiftKey ? at <= 0 : at === stops.length - 1 || !panel.current.contains(document.activeElement);
      if (!leaves) return;
      event.preventDefault();
      stops[event.shiftKey ? stops.length - 1 : 0]?.focus();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  return createPortal(
    <>
      <div className="scrim" onClick={onClose} />
      <aside className={wide ? "drawer wide" : "drawer"} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={panel} tabIndex={-1}>
        <header className="drawer-head">
          <h2 id={titleId} ref={heading} tabIndex={-1}>
            {title}
          </h2>
          <Button variant="ghost" small icon="close" aria-label="Close" onClick={onClose} />
        </header>
        <div className="drawer-body">{children}</div>
        {foot ? <div className="drawer-foot">{foot}</div> : null}
      </aside>
    </>,
    document.body,
  );
}

type Note = { id: number; text: string; tone: Tone };

// A store of its own and no context, so that any code can say something without being inside a provider.
let notes: Note[] = [];
let lastId = 0;
const listeners = new Set<() => void>();

function keep(next: Note[]) {
  notes = next;
  for (const tell of listeners) tell();
}

function subscribe(tell: () => void) {
  listeners.add(tell);
  return () => {
    listeners.delete(tell);
  };
}

export function toast(text: string, tone: Tone = "info"): void {
  const id = ++lastId;
  keep([...notes, { id, text, tone }].slice(-3));
  setTimeout(() => keep(notes.filter((note) => note.id !== id)), 5000);
}

// Mounted once by the shell. It shows what `toast` was given.
export function Toasts(): ReactNode {
  const shown = useSyncExternalStore(subscribe, () => notes);
  return (
    <div className="toasts" aria-live="polite">
      {shown.map((note) => (
        <div key={note.id} className="toast" data-tone={note.tone}>
          <Icon name={TONE_ICON[note.tone]} />
          <span>{note.text}</span>
        </div>
      ))}
    </div>
  );
}
