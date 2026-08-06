import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// Builds the real AnnotatedMarkdown component against an in-memory mock of
// @bb/plugin-sdk/app, for browser tests without a bb server.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  resolve: {
    alias: {
      "@bb/plugin-sdk/app": fileURLToPath(new URL("./mock-sdk.ts", import.meta.url)),
    },
  },
  esbuild: { jsx: "automatic" },
  build: { outDir: "dist", emptyOutDir: true },
  logLevel: "warn",
});
