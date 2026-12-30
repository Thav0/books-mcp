// Text to copy, and the command that does what the app cannot do yet.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./basics.tsx";

// A block of text to copy, with its copy button. A long line scrolls sideways unless `wrap` is given.
export function Code({ text, label, wrap }: { text: string; label?: string; wrap?: boolean }): ReactNode {
  const block = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  // A browser that refuses the clipboard still lets the person copy what is selected.
  function select() {
    if (block.current) window.getSelection()?.selectAllChildren(block.current);
  }

  function copy() {
    if (!navigator.clipboard) return select();
    navigator.clipboard.writeText(text).then(() => setCopied(true), select);
  }

  return (
    <div className="col">
      {label ? <div className="label">{label}</div> : null}
      <div className="code" data-wrap={wrap || undefined}>
        <pre ref={block} tabIndex={0} aria-label={label ?? "Text to copy"}>
          {text}
        </pre>
        <Button small icon={copied ? "check" : "copy"} onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </Button>
        <span className="sr-only" role="status">
          {copied ? "Copied to the clipboard." : ""}
        </span>
      </div>
    </div>
  );
}

// For an action that the app cannot do yet: one sentence and the command that does it.
export function CommandHint({ command, children }: { command: string; children?: ReactNode }): ReactNode {
  return (
    <div className="command-hint">
      <div>{children ?? "The app cannot do this yet. Run this in a terminal:"}</div>
      <Code text={command} wrap />
    </div>
  );
}
