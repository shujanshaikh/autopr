import { defineConfig } from "vite-plus";

export default defineConfig({
  resolve: { alias: [{ find: /^vitest$/, replacement: "vite-plus/test" }] },
  test: { server: { deps: { inline: ["@effect/vitest"] } } },
});
