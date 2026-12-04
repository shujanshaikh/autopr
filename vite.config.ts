import { defineConfig } from "vite-plus";

export default defineConfig({
  check: { fmt: false },
  fmt: {
    ignorePatterns: ["**/convex/_generated/**", "**/routeTree.gen.ts"],
  },
  lint: {
    ignorePatterns: ["**/convex/_generated/**", "**/routeTree.gen.ts"],
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "autopr", specifier: "./lint/no-comments-plugin.mjs" },
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "autopr/no-comments": "error",
      "typescript/no-explicit-any": "error",
    },
    overrides: [
      {
        files: ["packages/shared/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  regex: "^(node:|react($|/|-)|convex($|/)|@autopr/backend)",
                  message: "packages/shared runs on web and mobile alike: no Node, React, or Convex imports.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/web/src/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  regex: "^node:",
                  message: "Node built-ins belong in a *-server.ts module or src/trigger, so client bundles never pull them in.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/web/src/**/*-server.ts", "apps/web/src/**/*.test.{ts,tsx}", "apps/web/src/trigger/**"],
        rules: { "no-restricted-imports": "off" },
      },
      {
        files: ["packages/agent/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "ai",
                  importNames: ["streamText", "generateText", "streamObject", "generateObject", "ToolLoopAgent"],
                  message: "Autopr runs no model loop: the harness on Boat owns it (docs/adr/0011).",
                },
              ],
              patterns: [
                {
                  group: ["@ai-sdk/*"],
                  message: "Autopr runs no model loop: the harness on Boat owns it (docs/adr/0011).",
                },
              ],
            },
          ],
        },
      },
    ],
    options: { typeAware: true, typeCheck: true },
  },
});
