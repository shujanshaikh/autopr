import { testProjects } from "@autopr/config/test-projects";
import { defineConfig } from "vite-plus";
import { devtools } from "@tanstack/devtools-vite";
import type { PluginOption } from "vite-plus";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";

import babel from "@rolldown/plugin-babel";
import viteReact, { reactCompilerPreset } from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";

import { staticPages } from "./src/lib/static-pages";

const react = () => [viteReact(), babel({ presets: [reactCompilerPreset()] })];

const config = defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: process.env.VITEST === "true" ? [{ find: /^vitest$/, replacement: "vite-plus/test" }] : [],
  },
  server: {
    watch: {
      ignored: ["**/.trigger/**"],
    },
  },
  worker: { format: "es" },
  test: {
    projects: testProjects(import.meta.dirname, "src"),
    server: { deps: { inline: ["@effect/vitest"] } },
  },
  plugins:
    process.env.VITEST === "true"
      ? [react()]
      : [
          devtools(),
          nitro({
            traceDeps: ["react", "react-dom", "scheduler"],
          }) as PluginOption,
          tailwindcss(),
          tanstackStart(staticPages),
          react(),
        ],
});

export default config;
