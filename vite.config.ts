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
    },
    options: { typeAware: true, typeCheck: true },
  },
});
