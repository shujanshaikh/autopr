import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { buildDock } from "../build";
import { posixPath, windowsPath } from "./paths";

const root = realpathSync(mkdtempSync(join(tmpdir(), "dock-cli-")));
const install = join(root, "install");
const program = join(install, "autopr-dock.mjs");

const autopr = (...args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
  execFile(process.execPath, [program, ...args], { env: { ...process.env, AUTOPR_DOCK_DIR: join(root, "home"), NO_COLOR: "1" } }, (error, stdout, stderr) =>
    resolve({ code: error ? Number(error.code) : 0, out: `${stdout}${stderr}`.trim() }));
});

let version: string;

beforeAll(async () => {
  const release = await Effect.runPromise(buildDock);
  version = release.version;
  mkdirSync(install);
  writeFileSync(program, release.script);
  writeFileSync(join(install, "site.json"), JSON.stringify({ origin: "http://127.0.0.1:9", convexUrl: "http://127.0.0.1:9" }));
  writeFileSync(join(install, "manifest.json"), JSON.stringify({ version, files: { "autopr-dock.mjs": release.files["linux-x64"]!["autopr-dock.mjs"] } }));
}, 60_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("autopr dock", () => {
  it("prints its version and that nothing is paired", async () => {
    expect(await autopr("dock", "version")).toEqual({ code: 0, out: version });
    expect(await autopr("dock", "status")).toEqual({ code: 0, out: "Dock     not running\nDevice   not paired" });
  });

  it("links and unlinks folders", async () => {
    const folder = join(root, "src");
    mkdirSync(folder);
    expect((await autopr("dock", "dirs", "add", folder)).code).toBe(0);
    expect((await autopr("dock", "dirs")).out).toBe(folder);
    expect(await autopr("dock", "dirs", "remove", join(root, "other"))).toMatchObject({ code: 1, out: expect.stringContaining("is not linked") });
    expect((await autopr("dock", "dirs", "remove", folder)).code).toBe(0);
    expect((await autopr("dock", "dirs")).out).toMatch(/No linked folders/);
    expect((await autopr("dock", "dirs", "add", join(root, "missing"))).code).toBe(1);
  }, 30_000);

  it("finds a file that changed after the install", async () => {
    expect(await autopr("dock", "verify")).toMatchObject({ code: 0, out: expect.stringContaining("1 installed files match the list saved") });
    writeFileSync(program, `${readFileSync(program, "utf8")}\n`);
    expect(await autopr("dock", "verify")).toMatchObject({ code: 1, out: expect.stringContaining("autopr-dock.mjs changed after it was installed.") });
  }, 30_000);

  it("refuses to pair without a terminal, so no code lands in a log", async () => {
    const { code, out } = await autopr("dock");
    expect(code).toBe(1);
    expect(out).toMatch(/terminal/i);
    expect(out).not.toMatch(/[A-Z2-9]{4}-[A-Z2-9]{4}/);
  }, 30_000);
});

describe("Windows paths", () => {
  it("maps the paths Git Bash prints to native ones and back", () => {
    expect(windowsPath("/c/Users/dev/a b")).toBe("C:\\Users\\dev\\a b");
    expect(windowsPath("/c")).toBe("C:\\");
    expect(windowsPath("/tmp/x", "C:\\Temp")).toBe("C:\\Temp\\x");
    expect(posixPath("C:\\Users\\dev")).toBe("/c/Users/dev");
    expect(posixPath(windowsPath("/d/code/widget"))).toBe("/d/code/widget");
  });
});
