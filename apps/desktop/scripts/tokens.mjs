import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const read = (relative) => readFileSync(path(relative), "utf8");

const paletteCss = read("../../web/src/palettes.css");
const paletteList = read("../../web/src/lib/palette.ts");
const shapeSource = read("../../../packages/ui/src/lib/icon-shapes.ts");
const iconSource = read("../../../packages/ui/src/components/icons.tsx");

const { FILE_ICONS, ICON_BY_EXTENSION, ICON_BY_NAME } = await import("../../web/src/lib/file-icons.ts");
const COLORS = ["bg", "panel", "sidebar", "fg", "muted", "border", "primary", "on-primary"];

const snake = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toUpperCase();
const decimal = (value) => (/[.]/.test(value) ? value : `${value}.0`);

function color(value) {
  const oklch = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (oklch) return `Ink::Oklch(${oklch.slice(1).map(decimal).join(", ")})`;
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return `Ink::Hex(0x${hex[1].toLowerCase()})`;
  throw new Error(`Unsupported palette colour: ${value}`);
}

function palettes() {
  const labels = [...paletteList.matchAll(/\{ id: "([^"]+)", label: "([^"]+)" \}/g)];
  const entries = labels.map(([, id, label]) => {
    const block = new RegExp(`\\[data-palette="${id}"\\] \\{([^}]*)\\}`).exec(paletteCss);
    if (!block) throw new Error(`Palette ${id} is missing from palettes.css`);
    const side = (prefix) => COLORS.map((name) => {
      const value = new RegExp(`--${prefix}-${name}: ([^;]+);`).exec(block[1]);
      if (!value) throw new Error(`Palette ${id} has no --${prefix}-${name}`);
      return `            ${name.replace("-", "_")}: ${color(value[1])},`;
    }).join("\n");
    return `    PaletteSource {
        id: "${id}",
        label: "${label}",
        light: PaletteInks {
${side("pl")}
        },
        dark: PaletteInks {
${side("pd")}
        },
    },`;
  });
  return `use super::theme::{Ink, PaletteInks, PaletteSource};

pub static PALETTES: &[PaletteSource] = &[
${entries.join("\n")}
];
`;
}

function attributes(text) {
  const line = /\bline(?:=|: )"([^"]+)"/.exec(text)?.[1];
  const solid = /\bsolid(?:=|: )"([^"]+)"/.exec(text)?.[1];
  return { line, solid };
}

const markup = ({ line, solid }) => [
  line && `<path d="${line}" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`,
  solid && `<path d="${solid}" fill="currentColor" fill-rule="evenodd"/>`,
].filter(Boolean).join("");

const icon = (name, view, body) => `pub static ${snake(name)}: Icon = Icon {
    name: "${name}",
    view: ${decimal(String(view))},
    body: r#"${body}"#,
};`;

const LOGOS = [["autopr", "AutoprLogo"], ["openai", "OpenaiLogo"], ["anthropic", "AnthropicLogo"]];

function logos() {
  const entries = LOGOS.map(([file, name]) => {
    const source = read(`../../web/src/components/icons/${file}-logo.tsx`);
    const [left, top, width, height] = /viewBox="([^"]+)"/.exec(source)[1].split(" ").map(Number);
    const path = /\bd="([^"]+)"/.exec(source)[1];
    const size = Math.max(width, height);
    const shift = `${(size - width) / 2 - left} ${(size - height) / 2 - top}`;
    const filled = `<path d="${path}" fill="currentColor" fill-rule="evenodd"/>`;
    return icon(name, size, shift === "0 0" ? filled : `<g transform="translate(${shift})">${filled}</g>`);
  });
  return `use rune::Icon;

${entries.join("\n")}
`;
}

function fileIcons() {
  const title = (name) => name[0].toUpperCase() + name.slice(1);
  const pairs = (source) => [...source].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, name]) => `    ("${key}", FileKind::${title(name)}),`).join("\n");
  const names = Object.keys(FILE_ICONS);
  return `use rune::Icon;

use super::theme::FileTint;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
${names.map((name) => `    ${title(name)},`).join("\n")}
}

impl FileKind {
    pub fn icon(self) -> &'static Icon {
        match self {
${names.map((name) => `            FileKind::${title(name)} => &${snake(name)},`).join("\n")}
        }
    }

    pub fn tint(self) -> FileTint {
        match self {
${names.map((name) => `            FileKind::${title(name)} => FileTint::${title(FILE_ICONS[name].tint)},`).join("\n")}
        }
    }
}

pub static BY_NAME: &[(&str, FileKind)] = &[
${pairs(ICON_BY_NAME)}
];

pub static BY_EXTENSION: &[(&str, FileKind)] = &[
${pairs(ICON_BY_EXTENSION)}
];

${names.map((name) => icon(name, 16, markup(FILE_ICONS[name])).replace("pub static", "static")).join("\n")}
`;
}

function icons() {
  const shapes = new Map(
    [...shapeSource.matchAll(/export const (\w+): IconShape = \{([\s\S]*?)\n\}/g)].map(([, name, body]) => [name, attributes(body)]),
  );
  const glyphs = [...iconSource.matchAll(/export const (\w+): IconComponent = \(props\) => <Glyph ([\s\S]*?)\{\.\.\.props\} \/>/g)].map(
    ([, name, body]) => {
      const shared = /\{\.\.\.shapes\.(\w+)\}/.exec(body)?.[1];
      const shape = shared ? shapes.get(shared) : attributes(body);
      if (!shape || (!shape.line && !shape.solid)) throw new Error(`Icon ${name} has no shape`);
      return [name, shape];
    },
  );
  const entries = glyphs.map(([name, shape]) => icon(name, 16, markup(shape)));
  return `#![allow(dead_code)]

use rune::Icon;

${entries.join("\n")}
`;
}

const outputs = { "../src/ui/palettes.rs": palettes(), "../src/ui/icons.rs": icons(), "../src/ui/logos.rs": logos(), "../src/ui/file_icons.rs": fileIcons() };
const check = process.argv.includes("--check");
const stale = [];

for (const [file, source] of Object.entries(outputs)) {
  const formatted = execFileSync("rustfmt", ["--edition", "2024"], { input: source, encoding: "utf8", cwd: path("..") });
  if (!check) writeFileSync(path(file), formatted);
  else if (read(file) !== formatted) stale.push(file);
}

if (stale.length > 0) {
  console.error(`Out of date: ${stale.join(", ")}. Run node apps/desktop/scripts/tokens.mjs.`);
  process.exit(1);
}
