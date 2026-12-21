// Slot tests for app.tsx (SPEC §8). Pure tests run under `node --test`; these
// need JSX, the `@/` alias and jsdom, so they run under vitest.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  esbuild: { jsx: "automatic" },
  test: {
    include: ["test/**/*.test.tsx"],
    environment: "jsdom",
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
  },
});
