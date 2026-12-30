// Which screen an address shows. The library is the first page and comes with the shell. Each other screen is
// loaded when it is first opened, and a screen that throws never takes the shell down.
import { Component, lazy, Suspense, type ComponentType, type ReactNode } from "react";
import { Failed, Loading } from "../kit/index.tsx";
import LibraryView from "../library/index.tsx";
import { formatRoute } from "../lib/routes.ts";
import type { Route, ViewName } from "../state.ts";

type Screen = ComponentType<{ route: Route }>;

const LOADERS: Record<Exclude<ViewName, "library">, () => Promise<{ default: Screen }>> = {
  imports: () => import("../imports/index.tsx"),
  item: () => import("../item/index.tsx"),
  search: () => import("../search/index.tsx"),
  quality: () => import("../quality/index.tsx"),
  connect: () => import("../connect/index.tsx"),
  activity: () => import("../activity/index.tsx"),
  settings: () => import("../settings/index.tsx"),
};
const loaded = new Map<ViewName, Screen>();

function screenOf(view: ViewName): Screen {
  if (view === "library") return LibraryView;
  let screen = loaded.get(view);
  if (!screen) loaded.set(view, (screen = lazy(LOADERS[view])));
  return screen;
}

// React catches an error of a screen with a class only. Another address starts again with the screen.
class Boundary extends Component<{ address: string; onRetry(): void; children: ReactNode }, { failed: boolean; error: unknown }> {
  state = { failed: false, error: null as unknown };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error };
  }

  componentDidUpdate(before: { address: string }) {
    if (this.state.failed && before.address !== this.props.address) this.setState({ failed: false, error: null });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const retry = () => {
      this.props.onRetry();
      this.setState({ failed: false, error: null });
    };
    return (
      <div className="page">
        <Failed error={this.state.error} retry={retry} />
      </div>
    );
  }
}

export function View({ route }: { route: Route }) {
  const Screen = screenOf(route.view);
  return (
    <Boundary
      key={route.view}
      address={formatRoute(route.view, route.path, route.query)}
      onRetry={() => loaded.delete(route.view)}
    >
      <Suspense
        fallback={
          <div className="page">
            <Loading />
          </div>
        }
      >
        <Screen route={route} />
      </Suspense>
    </Boundary>
  );
}
