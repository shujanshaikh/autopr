import { layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "vite-plus/test";

import { buildDock } from "../build";
import { tempFolder } from "./device.test-helper";
import { posixPath, windowsPath } from "./paths";
import { NodeLayer } from "./platform";

class Installed extends Context.Service<Installed>()("@autopr/dock/cli.test/Installed", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* tempFolder;
    const install = path.join(root, "install");
    const program = path.join(install, "autopr-dock.mjs");
    const { files, script, version } = yield* buildDock;
    yield* fs.makeDirectory(install);
    yield* fs.writeFileString(program, script);
    yield* fs.writeFileString(path.join(install, "site.json"), JSON.stringify({ origin: "http://127.0.0.1:9", convexUrl: "http://127.0.0.1:9" }));
    yield* fs.writeFileString(path.join(install, "manifest.json"), JSON.stringify({
      version,
      files: { "autopr-dock.mjs": files["linux-x64"]!["autopr-dock.mjs"] },
    }));
    const autopr: (...args: string[]) => Effect.Effect<{ readonly code: number; readonly out: string }> = Effect.fnUntraced(function* (...args: string[]) {
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [program, ...args], {
        env: { AUTOPR_DOCK_DIR: path.join(root, "home"), NO_COLOR: "1" },
        extendEnv: true,
        stdin: "ignore",
      }));
      const out = yield* handle.all.pipe(Stream.decodeText, Stream.mkString);
      return { code: yield* handle.exitCode, out: out.trim() };
    }, Effect.scoped, Effect.orDie);
    return { root, program, version, autopr };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provideMerge(NodeLayer));
}

layer(Installed.layer, { timeout: "60 seconds", excludeTestServices: true })("autopr dock", (it) => {
  it.effect("prints its version and that nothing is paired", () => Effect.gen(function* () {
    const { autopr, version } = yield* Installed;
    expect(yield* autopr("dock", "version")).toEqual({ code: 0, out: version });
    expect(yield* autopr("dock", "status")).toEqual({ code: 0, out: "Dock     not running\nDevice   not paired" });
  }), 30_000);

  it.effect("links and unlinks folders", () => Effect.gen(function* () {
    const { autopr, root } = yield* Installed;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.join(root, "src");
    yield* fs.makeDirectory(folder);
    expect((yield* autopr("dock", "dirs", "add", folder)).code).toBe(0);
    expect((yield* autopr("dock", "dirs")).out).toBe(folder);
    expect(yield* autopr("dock", "dirs", "remove", path.join(root, "other"))).toMatchObject({ code: 1, out: expect.stringContaining("is not linked") });
    expect((yield* autopr("dock", "dirs", "remove", folder)).code).toBe(0);
    expect((yield* autopr("dock", "dirs")).out).toMatch(/No linked folders/);
    expect((yield* autopr("dock", "dirs", "add", path.join(root, "missing"))).code).toBe(1);
  }), 30_000);

  it.effect("finds a file that changed after the install", () => Effect.gen(function* () {
    const { autopr, program } = yield* Installed;
    const fs = yield* FileSystem.FileSystem;
    expect(yield* autopr("dock", "verify")).toMatchObject({ code: 0, out: expect.stringContaining("1 installed files match the list saved") });
    yield* fs.writeFileString(program, "\n", { flag: "a" });
    expect(yield* autopr("dock", "verify")).toMatchObject({ code: 1, out: expect.stringContaining("autopr-dock.mjs changed after it was installed.") });
  }), 30_000);

  it.effect("refuses to pair without a terminal, so no code lands in a log", () => Effect.gen(function* () {
    const { autopr } = yield* Installed;
    const { code, out } = yield* autopr("dock");
    expect(code).toBe(1);
    expect(out).toMatch(/terminal/i);
    expect(out).not.toMatch(/[A-Z2-9]{4}-[A-Z2-9]{4}/);
  }), 30_000);
});

describe("Windows paths", () => {
  it("maps the paths Git Bash prints to native ones and back", () => {
    const folders = { temp: "C:\\Temp", home: "C:\\Users\\dev" };
    expect(windowsPath("/c/Users/dev/a b", folders)).toBe("C:\\Users\\dev\\a b");
    expect(windowsPath("/c", folders)).toBe("C:\\");
    expect(windowsPath("/tmp/x", folders)).toBe("C:\\Temp\\x");
    expect(posixPath("C:\\Users\\dev")).toBe("/c/Users/dev");
    expect(posixPath("C:\\")).toBe("/c");
    expect(posixPath(windowsPath("/d/code/widget", folders))).toBe("/d/code/widget");
  });
});
