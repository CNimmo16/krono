import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "src/client",
  plugins: [react()],
  build: { outDir: "../../dist/client", emptyOutDir: true },
  // In dev, Vite serves the SPA with HMR and proxies the API to `wrangler dev`.
  server: { proxy: { "/api": "http://localhost:8787" } },
});
