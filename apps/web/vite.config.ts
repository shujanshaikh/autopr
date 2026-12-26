import { testProjects } from "@autopr/config/test-projects";
import { defineConfig, type PluginOption } from "vite-plus";
import babel from "@rolldown/plugin-babel";
import viteReact, { reactCompilerPreset } from "@vitejs/plugin-react";

import { staticPages } from "./src/lib/static-pages";

const appPlugins = async () => {
  const [{ devtools }, { nitro }, { default: tailwindcss }, { tanstackStart }] = await Promise.all([
    import("@tanstack/devtools-vite"),
    import("nitro/vite"),
    import("@tailwindcss/vite"),
    import("@tanstack/react-start/plugin/vite"),
  ]);

  return [
    devtools(),
    nitro({
      traceDeps: ["react", "react-dom", "scheduler"],
    }) as PluginOption,
    tailwindcss(),
    tanstackStart(staticPages),
  ];
};

const testing = process.env.VITEST === "true";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: testing ? [{ find: /^vitest$/, replacement: "vite-plus/test" }] : [],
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
  plugins: [testing ? [] : await appPlugins(), viteReact(), babel({ presets: [reactCompilerPreset()] })],
});
