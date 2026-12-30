// The whole window takes a dropped file.
import { useEffect, useState } from "react";
import { Icon } from "../kit/index.tsx";
import { watchDrags } from "../lib/drag.ts";
import { dropFiles } from "../state.ts";

export function DropOverlay() {
  const [over, setOver] = useState(false);
  useEffect(() => watchDrags(window, { over: setOver, drop: dropFiles }), []);
  if (!over) return null;
  return (
    <div className="drop-overlay">
      <div className="drop-overlay-box">
        <Icon name="drop" />
        <strong>Drop to add to your library</strong>
        <span className="muted">PDF, EPUB, Word, HTML, Markdown or subtitles</span>
      </div>
    </div>
  );
}
