import { archive, file, fileText, gitBranch, key, lock, picture, sliders, terminal, type IconShape } from "@autopr/ui/lib/icon-shapes";

type Tint = "amber" | "blue" | "cyan" | "gray" | "green" | "orange" | "purple" | "red";
type FileIcon = IconShape & { tint: Tint };

const braces = "M6 2.75c-1.5 0-2 .75-2 2v1.5C4 7.25 3.5 8 2.5 8c1 0 1.5.75 1.5 1.75v1.5c0 1.25.5 2 2 2M10 2.75c1.5 0 2 .75 2 2v1.5c0 1 .5 1.75 1.5 1.75-1 0-1.5.75-1.5 1.75v1.5c0 1.25-.5 2-2 2";
const brackets = "M5.25 4.5 1.75 8l3.5 3.5M10.75 4.5l3.5 3.5-3.5 3.5";
const letterJ = "M5.25 4.25v5.5a2 2 0 0 1-3.75 1";
const letterP = "M2.25 11.75v-7.5h2.5a2.1 2.1 0 0 1 0 4.2h-2.5";
const letterS = "M14 5.4a2.3 2.3 0 0 0-2.1-1.15c-1.3 0-2.15.7-2.15 1.75C9.75 8.6 14.25 7.4 14.25 10c0 1.05-.9 1.75-2.35 1.75A2.5 2.5 0 0 1 9.5 10.5";

export const FILE_ICONS = {
  archive: { ...archive, tint: "amber" },
  audio: { line: "M6 12V4l7-1.5v8M2.5 12a1.75 1.75 0 1 0 3.5 0 1.75 1.75 0 1 0-3.5 0zM9.5 10.5a1.75 1.75 0 1 0 3.5 0 1.75 1.75 0 1 0-3.5 0z", tint: "purple" },
  c: { line: "M10.9 5.1a3 3 0 0 0-5.65 1.5v2.8a3 3 0 0 0 5.65 1.5", tint: "blue" },
  code: { line: brackets, tint: "blue" },
  config: { ...sliders, tint: "gray" },
  css: { line: "M6.25 3 5 13M11 3 9.75 13M3 6.25h10.5M2.5 9.75H13", tint: "purple" },
  data: { line: braces, tint: "amber" },
  database: { line: "M2.75 4.25c0-1.1 2.35-2 5.25-2s5.25.9 5.25 2-2.35 2-5.25 2-5.25-.9-5.25-2v7.5c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2v-7.5M2.75 8c0 1.1 2.35 2 5.25 2s5.25-.9 5.25-2", tint: "blue" },
  document: { ...fileText, tint: "gray" },
  environment: { ...key, tint: "amber" },
  file: { ...file, tint: "gray" },
  font: { line: "M3 13 8 3l5 10M4.75 9.5h6.5", tint: "red" },
  git: { ...gitBranch, tint: "orange" },
  go: { line: "M7 5.25a2.6 2.6 0 0 0-4.75 1.4V9.4A2.5 2.5 0 0 0 7 10.5V8.25H5M9 6.6a2.5 2.5 0 0 1 5 0v2.8a2.5 2.5 0 0 1-5 0z", tint: "cyan" },
  image: { ...picture, tint: "green" },
  javascript: { line: letterJ + letterS, tint: "amber" },
  lock: { ...lock, tint: "gray" },
  markdown: { line: "M1.75 11.25v-6.5L4.5 8.25l2.75-3.5v6.5M11.75 4.75v6.25M9.5 8.9l2.25 2.25L14 8.9", tint: "blue" },
  markup: { line: `${brackets}M9 3.5 7 12.5`, tint: "orange" },
  package: { line: "M8 2 13.25 4.9v6.2L8 14l-5.25-2.9V4.9zM2.9 5 8 7.9 13.1 5M8 7.9V14", tint: "red" },
  python: { line: `${letterP}M9 4.25l2.5 3.5 2.5-3.5M11.5 7.75v4`, tint: "blue" },
  react: { line: "M1.75 8a6.25 2.4 0 1 0 12.5 0 6.25 2.4 0 1 0-12.5 0zM4.88 2.59a6.25 2.4 60 1 0 6.24 10.82 6.25 2.4 60 1 0-6.24-10.82zM11.12 2.59a6.25 2.4 120 1 0-6.24 10.82 6.25 2.4 120 1 0 6.24-10.82z", solid: "M7 8a1 1 0 1 0 2 0 1 1 0 1 0-2 0z", tint: "cyan" },
  ruby: { line: "M4.5 2.75h7L14 6l-6 7.5L2 6zM2 6h12M5.5 6 8 13.25 10.5 6", tint: "red" },
  rust: { line: `${letterP}M4.75 8.45l2.25 3.3${letterS}`, tint: "orange" },
  shell: { ...terminal, tint: "green" },
  table: { line: "M5.5 2.5h5a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3h-5a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3zM2.5 6.5h11M6.5 6.5v7", tint: "green" },
  test: { line: "M6 2.5h4M6.75 2.5v4L3.1 12a1 1 0 0 0 .85 1.5h8.1a1 1 0 0 0 .85-1.5L9.25 6.5v-4M4.75 10h6.5", tint: "green" },
  typescript: { line: `M1.75 4.25h5.5M4.5 4.25v7.5${letterS}`, tint: "blue" },
  video: { line: "M5 3h6a2.75 2.75 0 0 1 2.75 2.75v4.5A2.75 2.75 0 0 1 11 13H5a2.75 2.75 0 0 1-2.75-2.75v-4.5A2.75 2.75 0 0 1 5 3z", solid: "M6.75 6.1v3.8a.4.4 0 0 0 .6.35l3.1-1.9a.4.4 0 0 0 0-.7l-3.1-1.9a.4.4 0 0 0-.6.35z", tint: "purple" },
} satisfies Record<string, FileIcon>;

export type FileIconName = keyof typeof FILE_ICONS;

const scripts = ["ts", "tsx", "js", "jsx", "mts", "mjs", "cts", "cjs"];

const NAMES: Partial<Record<FileIconName, string[]>> = {
  config: ["makefile", "justfile", "procfile", ".editorconfig", ".npmrc", ".nvmrc", ".node-version", ".prettierrc", ".eslintrc", ".dockerignore", ".npmignore", ".prettierignore", ".eslintignore"],
  document: ["license", "licence", "readme", "changelog", "notice", "authors", "codeowners"],
  environment: [".env"],
  git: [".gitignore", ".gitattributes", ".gitmodules", ".gitkeep", ".mailmap"],
  lock: ["package-lock.json", "pnpm-lock.yaml", "npm-shrinkwrap.json", "bun.lockb", "go.sum"],
  package: ["package.json", "pnpm-workspace.yaml", "cargo.toml", "go.mod", "gemfile", "pyproject.toml", "requirements.txt", "composer.json", "dockerfile", "containerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"],
  shell: [".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile"],
};

const EXTENSIONS: Partial<Record<FileIconName, string[]>> = {
  archive: ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar"],
  audio: ["mp3", "wav", "ogg", "flac", "m4a", "aac"],
  c: ["c", "h", "cc", "cpp", "cxx", "hh", "hpp", "m", "mm"],
  code: ["java", "kt", "kts", "swift", "dart", "lua", "php", "scala", "cs", "fs", "ex", "exs", "erl", "hs", "clj", "elm", "zig", "nim", "r", "jl", "pl", "sol", "wat", "wasm", "graphql", "gql", "proto", "tf", "hcl", "nix", "ml"],
  config: ["yaml", "yml", "toml", "ini", "cfg", "conf", "config", "properties", "plist", ...scripts.map((script) => `config.${script}`)],
  css: ["css", "scss", "sass", "less", "styl", "pcss"],
  data: ["json", "jsonc", "json5", "jsonl", "ndjson", "geojson", "webmanifest", "map"],
  database: ["sql", "sqlite", "sqlite3", "db", "prisma"],
  document: ["txt", "log", "pdf", "doc", "docx", "rtf", "rst", "tex", "patch", "diff"],
  environment: ["env", "env.local", "env.example", "env.sample", "env.template", "env.development", "env.production", "env.staging", "env.test", "env.development.local", "env.production.local", "env.test.local", "pem", "key", "crt", "cert"],
  font: ["woff", "woff2", "ttf", "otf", "eot"],
  go: ["go"],
  image: ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico", "icns", "bmp", "tif", "tiff", "heic", "psd", "fig"],
  javascript: ["js", "mjs", "cjs"],
  lock: ["lock"],
  markdown: ["md", "mdx", "markdown"],
  markup: ["html", "htm", "xhtml", "xml", "vue", "svelte", "astro", "hbs", "ejs", "erb", "njk"],
  python: ["py", "pyi", "pyw", "ipynb"],
  react: ["tsx", "jsx"],
  ruby: ["rb", "rake", "gemspec"],
  rust: ["rs"],
  shell: ["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd"],
  table: ["csv", "tsv", "xls", "xlsx", "ods"],
  test: [...["test", "spec"].flatMap((kind) => scripts.map((script) => `${kind}.${script}`)), "snap"],
  typescript: ["ts", "mts", "cts"],
  video: ["mp4", "mov", "webm", "mkv", "avi", "m4v"],
};

function lookup(source: Partial<Record<FileIconName, string[]>>) {
  return new Map(Object.entries(source).flatMap(([name, keys]) => keys.map((key) => [key, name as FileIconName] as const)));
}

export const ICON_BY_NAME = lookup(NAMES);
export const ICON_BY_EXTENSION = lookup(EXTENSIONS);

export function fileIconName(fileName: string): FileIconName {
  const name = fileName.toLowerCase();
  const byName = ICON_BY_NAME.get(name);
  if (byName) return byName;
  for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
    const byExtension = ICON_BY_EXTENSION.get(name.slice(dot + 1));
    if (byExtension) return byExtension;
  }
  return "file";
}

export function fileTint(tint: Tint) {
  return `var(--file-${tint})`;
}
