import { Glyph } from "@autopr/ui/components/icons";

import { FILE_ICONS, fileIconName, fileTint } from "./file-icons";

export function pathParts(path: string): { name: string; dir: string } {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "") || path;
  const index = normalized.lastIndexOf("/");
  if (index === -1) {
    return { name: normalized, dir: "" };
  }
  return {
    name: normalized.slice(index + 1) || normalized,
    dir: normalized.slice(0, index),
  };
}

export function FileTypeIcon({ file, className }: { file: string; className?: string }) {
  const name = fileIconName(pathParts(file).name);
  const { tint, ...shape } = FILE_ICONS[name];
  return <Glyph {...shape} data-file-icon={name} className={className} style={{ color: fileTint(tint) }} />;
}
