import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const TARGETS = {
  "linux-x64": "bun-linux-x64-baseline",
  "linux-arm64": "bun-linux-arm64",
  "darwin-x64": "bun-darwin-x64",
  "darwin-arm64": "bun-darwin-arm64",
  "win32-x64": "bun-windows-x64-baseline",
};

const { values } = parseArgs({ options: {
  target: { type: "string", default: `${process.platform}-${process.arch}` },
  out: { type: "string" },
} });
const target = TARGETS[values.target];
if (!target) {
  console.error(`Pick a target from ${Object.keys(TARGETS).join(", ")}.`);
  process.exit(1);
}

const root = fileURLToPath(new URL("..", import.meta.url));
const host = values.target === `${process.platform}-${process.arch}`;
const windows = values.target.startsWith("win32");
const outfile = resolve(values.out ?? join(root, "dist", host ? "app" : values.target, windows ? "autopr-local.exe" : "autopr-local"));
const installed = join(homedir(), ".bun", "bin", process.platform === "win32" ? "bun.exe" : "bun");
const bun = existsSync(installed) ? installed : "bun";
const { status, error } = spawnSync(bun, [
  "build", "--compile", "--minify", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", `--target=${target}`,
  ...(windows && process.platform === "win32" ? ["--windows-hide-console"] : []),
  "src/main.ts", "--outfile", outfile,
], { cwd: root, stdio: "inherit" });
if (error) console.error("Install Bun from https://bun.sh to build the local agent.");
if (status === 0 && process.platform === "darwin" && values.target.startsWith("darwin")) {
  process.exit(spawnSync("codesign", ["--force", "--sign", "-", outfile], { stdio: "inherit" }).status ?? 1);
}
process.exit(status ?? 1);
