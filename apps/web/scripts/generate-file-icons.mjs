import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultIcon, getAllIcons } from "material-file-icons";

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/lib/file-icons");
const svgDir = path.join(outDir, "svg");

fs.rmSync(svgDir, { recursive: true, force: true });
fs.mkdirSync(svgDir, { recursive: true });

const files = {};
const extensions = {};
for (const icon of getAllIcons()) {
  fs.writeFileSync(path.join(svgDir, `${icon.name}.svg`), icon.svg);
  for (const file of icon.files ?? []) files[file] ??= icon.name;
  for (const extension of icon.extensions ?? []) extensions[extension] ??= icon.name;
}

const json = (value) => JSON.stringify(value, null, 2);
fs.writeFileSync(
  path.join(outDir, "lookup.gen.ts"),
  `export const DEFAULT_ICON = ${JSON.stringify(defaultIcon.name)};\n\n` +
    `export const ICON_BY_FILE: Record<string, string> = ${json(files)};\n\n` +
    `export const ICON_BY_EXTENSION: Record<string, string> = ${json(extensions)};\n`,
);
