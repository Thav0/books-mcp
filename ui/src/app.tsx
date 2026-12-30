import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";
import { Lock } from "./shell/lock.tsx";
import { Shell } from "./shell/shell.tsx";
import { queryClient, useStale } from "./state.ts";

// With no key of this start, or with the key of an earlier one, one plain page takes the place of the app.
export function App({ locked }: { locked: boolean }) {
  const stale = useStale();
  useEffect(() => {
    document.documentElement.dataset.app = "ready";
  }, []);
  if (locked || stale) return <Lock stale={stale} />;
  return (
    <QueryClientProvider client={queryClient}>
      <Shell />
    </QueryClientProvider>
  );
}
