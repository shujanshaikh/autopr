import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { WINDOWS } from "./paths";

const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "install", "install.sh"), "utf8");
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const platforms = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];

let root: string;
let home: string;
let served: string;

const executable = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "dock-install-")));
  home = join(root, "it's hôme");
  served = join(root, "served");
  mkdirSync(home);
  mkdirSync(served);
  for (const platform of platforms) executable(join(served, `node-v1-${platform}`, "bin", "node"), `exec '${process.execPath}' "$@"`);
  for (const platform of platforms) execFileSync("tar", ["-czf", `node-v1-${platform}.tar.gz`, `node-v1-${platform}/bin/node`], { cwd: served });
  executable(join(root, "bin", "curl"), `while [ $# -gt 2 ]; do shift; done\ncp "${served}/\${2##*/}" "$1"`);
  executable(join(root, "bin", "codesign"), "echo TeamIdentifier=HX7739G8FX >&2");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const install = (version: string, { script = `console.log("${version}")`, scriptSha = "" } = {}) => {
  const program = join(served, "autopr-dock");
  writeFileSync(program, script);
  const marks = {
    ORIGIN: "https://autopr.test",
    CONVEX_URL: "https://example.convex.cloud",
    VERSION: version,
    SCRIPT_SHA: scriptSha || sha256(program),
    NODE_VERSION: "v1",
    NODE_CASES: platforms.map((platform) =>
      `${platform}) archive_sha=${sha256(join(served, `node-v1-${platform}.tar.gz`))} node_sha=${sha256(join(served, `node-v1-${platform}`, "bin", "node"))} ;;`).join("\n"),
  };
  const input = Object.entries(marks).reduce((text, [mark, value]) => text.replaceAll(`@${mark}@`, value), template);
  const { status, stdout, stderr } = spawnSync("sh", [], {
    input,
    encoding: "utf8",
    env: { HOME: home, SHELL: "/bin/zsh", PATH: `${join(root, "bin")}:${process.env.PATH}` },
  });
  return { status, out: `${stdout}${stderr}` };
};

const autopr = () => execFileSync(join(home, ".autopr", "bin", "autopr"), ["dock", "version"], { encoding: "utf8" }).trim();

describe.skipIf(WINDOWS || process.getuid?.() === 0)("install.sh", () => {
  it("installs in a private folder, replaces an older version, and changes the profile once", () => {
    expect(install("1.0.0-one")).toMatchObject({ status: 0 });
    expect(autopr()).toBe("1.0.0-one");
    expect(statSync(join(home, ".autopr")).mode & 0o777).toBe(0o700);
    expect(install("1.0.0-two")).toMatchObject({ status: 0 });
    expect(autopr()).toBe("1.0.0-two");
    expect(readdirSync(join(home, ".autopr", "dock-install"))).toEqual(["1.0.0-two"]);
    expect(readFileSync(join(home, ".zshrc"), "utf8").trim().split("\n")).toEqual(["# autopr dock", "export PATH=\"$HOME/.autopr/bin:$PATH\""]);
  });

  it("leaves the installed version working when a download is wrong or does not run", () => {
    install("1.0.0-one");
    expect(install("1.0.0-two", { scriptSha: "0".repeat(64) })).toMatchObject({ status: 1, out: expect.stringContaining("checksum of autopr dock does not match") });
    expect(install("1.0.0-two", { script: "process.exit(3)" })).toMatchObject({ status: 1, out: expect.stringContaining("does not run on this machine") });
    expect(autopr()).toBe("1.0.0-one");
    expect(readdirSync(join(home, ".autopr", "dock-install"))).toEqual(["1.0.0-one"]);
  });

  it("refuses root and musl before it writes anything", () => {
    executable(join(root, "bin", "ldd"), "echo 'musl libc (x86_64)' >&2; exit 1");
    executable(join(root, "bin", "uname"), "[ \"$1\" = -s ] && echo Linux || echo x86_64");
    expect(install("1.0.0-one")).toMatchObject({ status: 1, out: expect.stringContaining("musl") });
    executable(join(root, "bin", "id"), "echo 0");
    expect(install("1.0.0-one")).toMatchObject({ status: 1, out: expect.stringContaining("do not install as root") });
    expect(existsSync(join(home, ".autopr"))).toBe(false);
  });
});
