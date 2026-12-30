import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The app server serves the files of ui/site, so the screen is built there. The policy of the server allows
// scripts and styles from its own address only, so nothing is put inline into the page.
export default defineConfig({
  plugins: [react()],
  build: { outDir: "site", emptyOutDir: true, target: "es2022", assetsInlineLimit: 0 },
});
