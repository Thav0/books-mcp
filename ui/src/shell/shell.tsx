// The frame around every screen: the sidebar, the top bar, the content area, the drop overlay and the toasts.
import { useLayoutEffect, useRef } from "react";
import { Toasts } from "../kit/index.tsx";
import { pageOf } from "../lib/routes.ts";
import { useRoute } from "../state.ts";
import { DropOverlay } from "./drop.tsx";
import { Sidebar } from "./sidebar.tsx";
import { Topbar } from "./topbar.tsx";
import { View } from "./views.tsx";

export function Shell() {
  const route = useRoute();
  const page = pageOf(route);
  const content = useRef<HTMLElement>(null);
  const shown = useRef(page);

  // After a move to another page the focus goes to the content, so a keyboard or a screen reader starts
  // there. It is a layout effect so that a screen which focuses a field of its own still wins.
  useLayoutEffect(() => {
    if (shown.current === page) return;
    shown.current = page;
    content.current!.focus({ preventScroll: true });
    content.current!.scrollTop = 0;
    window.scrollTo(0, 0);
  }, [page]);

  return (
    <div className="app">
      <a
        className="shell-skip"
        href="#content"
        onClick={(event) => {
          // The hash is the address of a screen, so the link must not change it.
          event.preventDefault();
          content.current!.focus();
        }}
      >
        Skip to the content
      </a>
      <Sidebar view={route.view} />
      <div className="main">
        <Topbar />
        <main id="content" className="shell-content" ref={content} tabIndex={-1} data-scroll>
          <View route={route} />
        </main>
      </div>
      <DropOverlay />
      <Toasts />
    </div>
  );
}
