// The band that takes files, and the four steps that follow.
import { useRef } from "react";
import { Button, Icon } from "../kit/index.tsx";
import { dropFiles } from "../state.ts";

const STEPS = [
  { name: "Convert", text: "The file becomes clean text." },
  { name: "Chunk", text: "The text is cut into passages." },
  { name: "Embed", text: "Each passage gets numbers for its meaning." },
  { name: "Check", text: "Saved questions show what changed." },
];

export function DropBand() {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="drop">
      <div className="drop-title">
        <Icon name="drop" />
        <span>Drop a file anywhere in this window, or pick one.</span>
      </div>
      <Button variant="primary" icon="plus" onClick={() => input.current?.click()}>
        Add files
      </Button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label="Files to add"
        onChange={(event) => {
          dropFiles(Array.from(event.target.files ?? []));
          // The same file can then be picked again.
          event.target.value = "";
        }}
      />
      <div className="help">PDF, EPUB, Word, HTML, Markdown and subtitle files.</div>
      <ol className="library-steps" aria-label="What happens next">
        {STEPS.map((step, at) => (
          <li key={step.name}>
            <span className="library-step-number" aria-hidden="true">
              {at + 1}
            </span>
            <span className="library-step-words">
              <span className="strong">{step.name}</span>
              <span className="help">{step.text}</span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
