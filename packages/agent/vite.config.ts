import { defineConfig } from "vite-plus";

// `@effect/vitest` imports `vitest`; point it at the instance `vp test` runs.
export default defineConfig({
  resolve: { alias: [{ find: /^vitest$/, replacement: "vite-plus/test" }] },
  test: { server: { deps: { inline: ["@effect/vitest"] } } },
});
