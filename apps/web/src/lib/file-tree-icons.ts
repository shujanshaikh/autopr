import { chevronDown, type IconShape } from "@autopr/ui/lib/icon-shapes";
import type { FileTreeIconConfig } from "@pierre/trees";

import { FILE_ICONS, fileTint, ICON_BY_EXTENSION, ICON_BY_NAME, type FileIconName } from "./file-icons";
import { shapePaths } from "./icon-markup";

const CHEVRON = "autopr-chevron";
const symbolId = (name: string) => `autopr-file-${name}`;
const symbol = (id: string, shape: IconShape, color: string) => `<symbol id="${id}" viewBox="0 0 16 16">${shapePaths(shape, color)}</symbol>`;
const rules = (icons: Map<string, FileIconName>) => Object.fromEntries([...icons].map(([key, name]) => [key, symbolId(name)]));

export const FILE_TREE_ICONS: FileTreeIconConfig = {
  set: "none",
  spriteSheet: `<svg data-icon-sprite aria-hidden="true" width="0" height="0">${[
    symbol(CHEVRON, chevronDown, "currentColor"),
    ...Object.entries(FILE_ICONS).map(([name, icon]) => symbol(symbolId(name), icon, fileTint(icon.tint))),
  ].join("")}</svg>`,
  remap: { "file-tree-icon-chevron": CHEVRON, "file-tree-icon-file": symbolId("file") },
  byFileName: rules(ICON_BY_NAME),
  byFileExtension: rules(ICON_BY_EXTENSION),
};
