// Watches the drags over the window. Only files from outside count: a dragged link, picture or selection of
// the page itself never shows the overlay.
type DragLike = Event & {
  key?: string;
  dataTransfer?: { types: ArrayLike<string>; files: ArrayLike<File>; dropEffect: string } | null;
};

export function watchDrags(
  target: EventTarget,
  on: { over(over: boolean): void; drop(files: File[]): void },
): () => void {
  // Each element that the pointer enters and leaves tells the window, so only a count says whether it is inside.
  let depth = 0;
  let own = false;
  const count = (next: number) => {
    depth = next;
    on.over(depth > 0);
  };
  const holdsFiles = (event: DragLike) => !own && Array.from(event.dataTransfer?.types ?? []).includes("Files");

  const listeners: Record<string, (event: DragLike) => void> = {
    dragstart: (event) => {
      own = !event.defaultPrevented;
    },
    dragend: () => {
      own = false;
      count(0);
    },
    dragenter: (event) => {
      if (!holdsFiles(event)) return;
      event.preventDefault();
      count(depth + 1);
    },
    dragover: (event) => {
      if (!holdsFiles(event)) return;
      event.preventDefault(); // without this the browser opens the file instead of dropping it
      event.dataTransfer!.dropEffect = "copy";
    },
    dragleave: (event) => {
      if (holdsFiles(event)) count(Math.max(0, depth - 1));
    },
    drop: (event) => {
      if (!holdsFiles(event)) return;
      event.preventDefault();
      count(0);
      on.drop(Array.from(event.dataTransfer!.files));
    },
    keydown: (event) => {
      if (event.key === "Escape" && depth > 0) count(0);
    },
  };

  const entries = Object.entries(listeners) as [string, (event: Event) => void][];
  for (const [type, listener] of entries) target.addEventListener(type, listener);
  return () => {
    for (const [type, listener] of entries) target.removeEventListener(type, listener);
  };
}
