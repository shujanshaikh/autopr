import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Stream } from "effect";
import { Digest } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect } from "vite-plus/test";

import { tempFolder, WINDOWS } from "./device.test-helper";
import { NodeLayer } from "./platform";

const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];

const machine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const template = yield* fs.readFileString(yield* path.fromFileUrl(new URL("../install/install.sh", import.meta.url)));
  const root = yield* tempFolder;
  const home = path.join(root, "it's hôme");
  const served = path.join(root, "served");
  const sha256 = (file: string) => Effect.flatMap(fs.readFile(file), (data) => digest.digestHex(Digest.sha256, data));

  const executable = Effect.fnUntraced(function* (file: string, body: string) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, `#!/bin/sh\n${body}\n`);
    yield* fs.chmod(file, 0o755);
  });

  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(served);
  const cases = yield* Effect.forEach(PLATFORMS, Effect.fnUntraced(function* (platform) {
    const folder = `node-v1-${platform}`;
    const node = path.join(served, folder, "bin", "node");
    yield* executable(node, `exec '${process.execPath}' "$@"`);
    yield* spawner.string(ChildProcess.make("tar", ["-czf", `${folder}.tar.gz`, `${folder}/bin/node`], { cwd: served }));
    return `${platform}) archive_sha=${yield* sha256(path.join(served, `${folder}.tar.gz`))} node_sha=${yield* sha256(node)} ;;`;
  }));
  yield* executable(path.join(root, "bin", "curl"), `while [ $# -gt 2 ]; do shift; done\ncp "${served}/\${2##*/}" "$1"`);
  yield* executable(path.join(root, "bin", "codesign"), "echo TeamIdentifier=HX7739G8FX >&2");

  const install = Effect.fnUntraced(function* (version: string, { script = `console.log("${version}")`, scriptSha = "" } = {}) {
    const program = path.join(served, "autopr-dock");
    yield* fs.writeFileString(program, script);
    const marks = {
      ORIGIN: "https://autopr.test",
      CONVEX_URL: "https://example.convex.cloud",
      VERSION: version,
      SCRIPT_SHA: scriptSha || (yield* sha256(program)),
      NODE_VERSION: "v1",
      NODE_CASES: cases.join("\n"),
    };
    const input = Object.entries(marks).reduce((text, [mark, value]) => text.replaceAll(`@${mark}@`, value), template);
    const handle = yield* spawner.spawn(ChildProcess.make("sh", [], {
      stdin: Stream.encodeText(Stream.succeed(input)),
      env: { HOME: home, SHELL: "/bin/zsh", PATH: `${path.join(root, "bin")}:${process.env.PATH}` },
    }));
    const out = yield* handle.all.pipe(Stream.decodeText, Stream.mkString);
    return { status: yield* handle.exitCode, out };
  }, Effect.scoped);

  const version = Effect.map(
    spawner.string(ChildProcess.make(path.join(home, ".autopr", "bin", "autopr"), ["dock", "version"])),
    (printed) => printed.trim(),
  );

  return { fs, path, root, home, executable, install, version };
});

type Machine = Effect.Success<typeof machine>;

const test = (name: string, body: (installer: Machine) => Effect.Effect<void, unknown>) =>
  it.live(name, () => Effect.flatMap(machine, body).pipe(Effect.provide(NodeLayer)), 20_000);

describe.skipIf(WINDOWS || process.getuid?.() === 0)("install.sh", () => {
  test("installs in a private folder, replaces an older version, and changes the profile once", ({ fs, path, home, install, version }) => Effect.gen(function* () {
    expect(yield* install("1.0.0-one")).toMatchObject({ status: 0 });
    expect(yield* version).toBe("1.0.0-one");
    expect((yield* fs.stat(path.join(home, ".autopr"))).mode & 0o777).toBe(0o700);
    expect(yield* install("1.0.0-two")).toMatchObject({ status: 0 });
    expect(yield* version).toBe("1.0.0-two");
    expect(yield* fs.readDirectory(path.join(home, ".autopr", "dock-install"))).toEqual(["1.0.0-two"]);
    expect((yield* fs.readFileString(path.join(home, ".zshrc"))).trim().split("\n")).toEqual(["# autopr dock", "export PATH=\"$HOME/.autopr/bin:$PATH\""]);
  }));

  test("leaves the installed version working when a download is wrong or does not run", ({ fs, path, home, install, version }) => Effect.gen(function* () {
    yield* install("1.0.0-one");
    expect(yield* install("1.0.0-two", { scriptSha: "0".repeat(64) })).toMatchObject({ status: 1, out: expect.stringContaining("checksum of autopr dock does not match") });
    expect(yield* install("1.0.0-two", { script: "process.exit(3)" })).toMatchObject({ status: 1, out: expect.stringContaining("does not run on this machine") });
    expect(yield* version).toBe("1.0.0-one");
    expect(yield* fs.readDirectory(path.join(home, ".autopr", "dock-install"))).toEqual(["1.0.0-one"]);
  }));

  test("refuses root and musl before it writes anything", ({ fs, path, root, home, executable, install }) => Effect.gen(function* () {
    yield* executable(path.join(root, "bin", "ldd"), "echo 'musl libc (x86_64)' >&2; exit 1");
    yield* executable(path.join(root, "bin", "uname"), "[ \"$1\" = -s ] && echo Linux || echo x86_64");
    expect(yield* install("1.0.0-one")).toMatchObject({ status: 1, out: expect.stringContaining("musl") });
    yield* executable(path.join(root, "bin", "id"), "echo 0");
    expect(yield* install("1.0.0-one")).toMatchObject({ status: 1, out: expect.stringContaining("do not install as root") });
    expect(yield* fs.exists(path.join(home, ".autopr"))).toBe(false);
  }));
});
