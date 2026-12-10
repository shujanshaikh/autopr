import { buildDock } from "@autopr/dock/build";
import { Effect } from "effect";
import { defineConfig } from "vite-plus";
import { devtools } from "@tanstack/devtools-vite";
import type { PluginOption } from "vite-plus";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";

import babel from "@rolldown/plugin-babel";
import viteReact, { reactCompilerPreset } from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defaultIcon, getAllIcons } from "material-file-icons";
import { nitro } from "nitro/vite";

const react = () => [viteReact(), babel({ presets: [reactCompilerPreset()] })];

const fileIcons = (): PluginOption => ({
  name: "file-icons",
  resolveId: (id) => (id.startsWith("virtual:file-icon") ? `\0${id}` : undefined),
  load(id) {
    const icons = getAllIcons();
    if (id.startsWith("\0virtual:file-icon/")) {
      const name = id.slice("\0virtual:file-icon/".length);
      return `export default ${JSON.stringify(icons.find((icon) => icon.name === name)?.svg)}`;
    }
    if (id !== "\0virtual:file-icons") return;
    const files: Record<string, string> = {};
    const extensions: Record<string, string> = {};
    for (const icon of icons) {
      for (const file of icon.files ?? []) files[file] ??= icon.name;
      for (const extension of icon.extensions ?? []) extensions[extension] ??= icon.name;
    }
    const map = (entries: Record<string, string>) => `new Map(Object.entries(${JSON.stringify(entries)}))`;
    return [
      `export const DEFAULT_ICON = ${JSON.stringify(defaultIcon.name)};`,
      `export const ICON_BY_FILE = ${map(files)};`,
      `export const ICON_BY_EXTENSION = ${map(extensions)};`,
      `export const svgLoaders = {${icons.map(({ name }) => `${JSON.stringify(name)}: () => import(${JSON.stringify(`virtual:file-icon/${name}`)})`).join(",")}};`,
    ].join("\n");
  },
});

const DOCK_RELEASE = "virtual:dock-release";

const dockRelease = (): PluginOption => ({
  name: "dock-release",
  resolveId: (id) => (id === DOCK_RELEASE ? `\0${id}` : undefined),
  load: async (id) => (id === `\0${DOCK_RELEASE}` ? `export default ${JSON.stringify(await Effect.runPromise(buildDock))};` : undefined),
});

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
  test: { server: { deps: { inline: ["@effect/vitest"] } } },
  plugins:
    process.env.VITEST === "true"
      ? [react(), fileIcons(), dockRelease()]
      : [
          devtools(),
          nitro({
            traceDeps: ["react", "react-dom", "scheduler"],
          }) as PluginOption,
          tailwindcss(),
          tanstackStart(),
          react(),
          fileIcons(),
          dockRelease(),
        ],
});

export default config;
