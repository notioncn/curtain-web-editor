import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Relative base so the same build works under a GitHub Pages project
  // subpath (https://<user>.github.io/<repo>/) and under local preview.
  // v0.2.0 Pages change only; app code unchanged.
  base: "./",
  server: { port: 5173, host: true },
  build: { outDir: "dist" },
});
