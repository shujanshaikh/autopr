import { testProjects } from "@autopr/config/test-projects";
import { defineConfig } from "vite-plus";

export default defineConfig({
  resolve: { alias: [{ find: /^vitest$/, replacement: "vite-plus/test" }] },
  test: {
    projects: testProjects(import.meta.dirname, "convex"),
    server: { deps: { inline: ["@effect/vitest"] } },
  },
});
