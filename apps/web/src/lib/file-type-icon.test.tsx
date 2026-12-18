import { createFileTreeIconResolver, type FileTreeIcons } from "@pierre/trees";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { FILE_ICONS, fileIconName, ICON_BY_EXTENSION, ICON_BY_NAME } from "./file-icons";
import { FILE_TREE_ICONS } from "./file-tree-icons";
import { FileTypeIcon } from "./file-type-icon";

const names = [
  ...ICON_BY_NAME.keys(),
  ...[...ICON_BY_EXTENSION.keys()].map((extension) => `file.${extension}`),
  "README",
  "archive.tar.gz",
  "trailing.",
  "constructor",
  "x.__proto__",
];

describe("FileTypeIcon", () => {
  it.each([
    ["src/app.tsx", "react"],
    ["src/button.spec.tsx", "test"],
    ["types.d.ts", "typescript"],
    ["vite.config.ts", "config"],
    ["apps/web/package.json", "package"],
    ["Dockerfile", "package"],
    ["pnpm-lock.yaml", "lock"],
    [".env.local", "environment"],
    ["README.md", "markdown"],
    ["LICENSE", "document"],
    ["constructor", "file"],
    ["notes.unknown", "file"],
  ])("draws %s as %s", (path, icon) => {
    expect(renderToStaticMarkup(<FileTypeIcon file={path} />)).toContain(`data-file-icon="${icon}"`);
  });

  it("gives the Files tab the same icon for every name", () => {
    const { resolveIcon } = createFileTreeIconResolver(FILE_TREE_ICONS as FileTreeIcons);
    for (const name of names) {
      expect(resolveIcon("file-tree-icon-file", `src/${name}`).name, name).toBe(`autopr-file-${fileIconName(name)}`);
    }
  });

  it("puts every icon in the Files tab sheet", () => {
    for (const name of Object.keys(FILE_ICONS)) expect(FILE_TREE_ICONS.spriteSheet).toContain(`id="autopr-file-${name}"`);
  });
});
