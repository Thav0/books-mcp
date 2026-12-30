// The parts that show what a library holds: a time, a heading tree and the change between two lists.
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons.tsx";
import { count } from "./numbers.ts";

const relative = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31_536_000],
  ["month", 2_592_000],
  ["week", 604_800],
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
];

// A time as "3 minutes ago", with the full date on hover. It has no timer: it shows what was true when it was drawn.
export function Time({ iso }: { iso: string | null }): ReactNode {
  if (iso === null) return <span className="muted">never</span>;
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return <span>{iso}</span>;
  const seconds = (then.getTime() - Date.now()) / 1000;
  const unit = UNITS.find(([, size]) => Math.abs(seconds) >= size);
  return (
    <time dateTime={iso} title={then.toLocaleString("en-US", { dateStyle: "full", timeStyle: "medium" })}>
      {unit ? relative.format(Math.trunc(seconds / unit[1]), unit[0]) : "just now"}
    </time>
  );
}

export type TreeNode = { title: string; count?: number; note?: string; children?: TreeNode[] };

const largestCount = (nodes: TreeNode[]): number => nodes.reduce((most, node) => Math.max(most, node.count ?? 0, largestCount(node.children ?? [])), 0);

function Branch({ nodes, largest, label }: { nodes: TreeNode[]; largest: number; label?: string }): ReactNode {
  return (
    <ul className="tree" aria-label={label}>
      {nodes.map((node, at) => (
        <li key={at}>
          <div className="tree-node">
            <span className="tree-title">
              {node.title}
              {node.note ? <span className="muted small"> {node.note}</span> : null}
            </span>
            <span className="tree-count">{node.count === undefined ? "" : count(node.count)}</span>
            <span className="tree-bar" aria-hidden="true" data-none={node.count === undefined || undefined}>
              <i style={{ width: `${largest ? ((node.count ?? 0) / largest) * 100 : 0}%` }} />
            </span>
          </div>
          {node.children?.length ? <Branch nodes={node.children} largest={largest} /> : null}
        </li>
      ))}
    </ul>
  );
}

// A heading tree with a count and a small bar for each node, measured against the largest count of the whole tree.
export function Tree({ nodes, label }: { nodes: TreeNode[]; label: string }): ReactNode {
  return <Branch nodes={nodes} largest={largestCount(nodes)} label={label} />;
}

type Mark = "new" | "moved" | "gone";
const MARK_ICON: Record<Mark, IconName> = { new: "plus", moved: "arrow-up", gone: "close" };
const MARK_CLASS: Record<Mark, string> = { new: "added", moved: "moved", gone: "gone" };

// Equal texts are paired in the order they come, so two chunks under the same heading do not mark each other.
function compare(before: string[], after: string[]): { before: (Mark | null)[]; after: { mark: Mark | null; was: number | null }[] } {
  const places = new Map<string, number[]>();
  before.forEach((item, at) => places.set(item, [...(places.get(item) ?? []), at]));
  const paired = new Set<number>();
  const marks = after.map((item, at) => {
    const was = places.get(item)?.shift() ?? null;
    if (was === null) return { mark: "new" as const, was };
    paired.add(was);
    return { mark: was === at ? null : ("moved" as const), was };
  });
  return { before: before.map((_, at) => (paired.has(at) ? null : "gone")), after: marks };
}

function Column({ side, label, items }: { side: "before" | "after"; label: string; items: { text: string; mark: Mark | null; icon?: IconName }[] }): ReactNode {
  return (
    <div className={`diff-${side}`}>
      <div className="label">{label}</div>
      {items.length ? (
        <ol>
          {items.map((item, at) => (
            <li key={at} className={item.mark ? MARK_CLASS[item.mark] : undefined}>
              {item.text}
              {item.mark ? (
                <span className="diff-mark">
                  <Icon name={item.icon ?? MARK_ICON[item.mark]} size={12} />
                  {item.mark}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      ) : (
        <p className="muted small">This list is empty.</p>
      )}
    </div>
  );
}

// Two lists side by side, with the items that moved, came or went marked by an icon and a word.
export function DiffLists({ before, after, beforeLabel = "Before", afterLabel = "After" }: { before: string[]; after: string[]; beforeLabel?: string; afterLabel?: string }): ReactNode {
  const marks = compare(before, after);
  return (
    <div className="diff">
      <Column side="before" label={beforeLabel} items={before.map((text, at) => ({ text, mark: marks.before[at] }))} />
      <Column
        side="after"
        label={afterLabel}
        items={after.map((text, at) => {
          const { mark, was } = marks.after[at];
          return { text, mark, icon: mark === "moved" && was !== null && was < at ? "arrow-down" : undefined };
        })}
      />
    </div>
  );
}
