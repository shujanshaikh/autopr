import { defineConfig } from "vite-plus";
import { devtools } from "@tanstack/devtools-vite";
import type { PluginOption } from "vite-plus";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";

import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";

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
  test: { server: { deps: { inline: ["@effect/vitest"] } } },
  plugins:
    process.env.VITEST === "true"
      ? [viteReact()]
      : [
          devtools(),
          nitro({
            traceDeps: ["react", "react-dom", "scheduler"],
          }) as PluginOption,
          tailwindcss(),
          tanstackStart(),
          viteReact(),
        ],
});

export default config;
