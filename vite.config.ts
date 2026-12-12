import { defineConfig, transformWithEsbuild } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "codemux:compact-identifiers",
      apply: "build",
      renderChunk(code, chunk) {
        // Renaming identifiers again in pre-minified xterm.js breaks
        // _innerWrite / requestMode. Scope the exception to its chunks.
        if (chunk.moduleIds.some((id) => id.includes("/@xterm/"))) return null;
        return transformWithEsbuild(code, chunk.fileName, {
          loader: "js",
          minifyIdentifiers: true,
        });
      },
    },
  ],
  test: {
    environment: "jsdom",
    setupFiles: ["./vitest.setup.ts"],
    // The sidecar has its own test suite that runs under `bun test` (it
    // imports from "bun:test"). Without this exclude, Vitest crawls into
    // sidecar/ and tries to load those files, then fails because Vite
    // externalizes "bun:test" for the browser environment.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/src-tauri/**",
      "sidecar/**",
      // Isolated plugin author suites exercise real Node/Bun subprocesses.
      "packages/plugin-sdk/test/**",
      "examples/plugins/platform-*/test/**",
      // Agent worktrees carry stale full copies of the repo; without this
      // exclude Vitest crawls in and runs every copy's suite too.
      "**/.claude/**",
    ],
  },
  resolve: {
    alias: {
      "@codemux/sdk": path.resolve(__dirname, "./src/sdk/index.ts"),
      "@": path.resolve(__dirname, "./src"),
    },
  },
  // Vite still minifies syntax and whitespace across the whole build.
  esbuild: { minifyIdentifiers: false },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
