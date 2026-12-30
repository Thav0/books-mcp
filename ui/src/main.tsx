import { createRoot } from "react-dom/client";
import "./kit.css";
import "./shell/shell.css";
import { App } from "./app.tsx";
import { takeToken } from "./lib/token.ts";
import { start, TOKEN_KEY } from "./state.ts";

// Moves the key of this start from the address into the tab's storage. The entry of the history is replaced,
// so the key stays in none of them.
function takeKey(): string | null {
  let stored: string | null = null;
  try {
    stored = sessionStorage.getItem(TOKEN_KEY);
  } catch {}
  const { token, fromAddress } = takeToken(location.hash, stored);
  if (location.hash.startsWith("#token=")) history.replaceState(null, "", "#/library");
  if (token !== null && fromAddress) {
    try {
      sessionStorage.setItem(TOKEN_KEY, token);
    } catch {}
  }
  return token;
}

const token = takeKey();

// The new link of a later start, pasted into this tab, changes only the part after "#", which loads nothing.
window.addEventListener("hashchange", () => {
  if (!location.hash.startsWith("#token=")) return;
  takeKey();
  location.reload();
});

if (token !== null) start(token);
createRoot(document.getElementById("root")!).render(<App locked={token === null} />);
