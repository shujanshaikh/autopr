import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "@effect/vitest";
import { applyFileDiff, type PatchOperation } from "@autopr/shared/patch";
import { Effect } from "effect";
import { describe, expect, onTestFinished, vi } from "vite-plus/test";

import { hostProvider, hostSession } from "../test/host";
import { applyPatchOperation, type PatchResult } from "./patch";
import { machineTools } from "./tools";

const patchDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "autopr-patch-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const workspace = Effect.gen(function* () {
  const dir = patchDir();
  writeFileSync(join(dir, "sum.js"), "export function sum(a, b) {\n  return a - b;\n}\n");
  const session = yield* Effect.promise(() => hostSession(dir));
  return { dir, session, apply: (operation: PatchOperation) => applyPatchOperation(session, operation) };
});

const watched = Effect.gen(function* () {
  const dir = patchDir();
  const provider = hostProvider();
  const calls = {
    exec: vi.spyOn(provider, "exec"),
    read: vi.spyOn(provider.files, "read"),
    stat: vi.spyOn(provider.files, "stat"),
    write: vi.spyOn(provider.files, "write"),
  };
  const session = yield* Effect.promise(() => hostSession(dir, provider));
  return {
    calls,
    file: join(dir, "a.txt"),
    counts: () => Object.fromEntries(Object.entries(calls).map(([name, call]) => [name, call.mock.calls.length])),
    update: (diff: string) => applyPatchOperation(session, { type: "update_file", path: "a.txt", diff }),
  };
});

const IN_ONE_COMMAND = { exec: 1, read: 0, stat: 0, write: 0 };
const COMMAND_THEN_WRITE = { exec: 1, read: 0, stat: 0, write: 1 };
const READ_THEN_WRITE = { exec: 0, read: 1, stat: 0, write: 1 };
const REPLACE_TWO = "@@\n one\n-two\n+2";

describe("applyPatchOperation", () => {
  it.live("updates, creates and deletes files on the machine", () => Effect.gen(function* () {
    const { dir, apply } = yield* workspace;

    expect(yield* apply({ type: "update_file", path: "sum.js", diff: "@@\n export function sum(a, b) {\n-  return a - b;\n+  return a + b;\n }" }))
      .toEqual({ status: "completed", output: "Updated sum.js." });
    expect(readFileSync(join(dir, "sum.js"), "utf8")).toBe("export function sum(a, b) {\n  return a + b;\n}\n");

    expect(yield* apply({ type: "create_file", path: "lib/deep/new.js", diff: "+export const one = 1;" })).toMatchObject({ status: "completed" });
    expect(readFileSync(join(dir, "lib/deep/new.js"), "utf8")).toBe("export const one = 1;\n");

    expect(yield* apply({ type: "delete_file", path: "lib/deep/new.js" })).toMatchObject({ status: "completed" });
    expect(existsSync(join(dir, "lib/deep/new.js"))).toBe(false);
  }));

  it.live("sends small exact edits to the machine and falls back before writing a partially matched diff", () => Effect.gen(function* () {
    const dir = patchDir();
    const file = join(dir, "large.txt");
    const prefix = "unchanged\n".repeat(10000);
    writeFileSync(file, prefix + "first\n  second\nlast\n");
    const provider = hostProvider();
    const read = vi.spyOn(provider.files, "read");
    const write = vi.spyOn(provider.files, "write");
    const exec = vi.spyOn(provider, "exec");
    const session = yield* Effect.promise(() => hostSession(dir, provider));
    const patch = (diff: string) => applyPatchOperation(session, { type: "update_file", path: "large.txt", diff });
    expect(yield* patch("@@\n-first\n+one\n@@\n-last\n+three")).toMatchObject({ status: "completed" });
    expect(readFileSync(file, "utf8")).toBe(prefix + "one\n  second\nthree\n");
    expect(exec).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    expect(yield* patch("@@\n-one\n+1\n@@\n-second\n+2")).toMatchObject({ status: "completed" });
    expect(readFileSync(file, "utf8")).toBe(prefix + "1\n2\nthree\n");
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  }));

  it.live("falls back without Node but never repeats a write after a lost acknowledgement", () => Effect.gen(function* () {
    const { dir } = yield* workspace;
    const file = join(dir, "large.txt");
    const prefix = "unchanged\n".repeat(500);
    writeFileSync(file, prefix + "last\n");
    const provider = hostProvider();
    const exec = vi.spyOn(provider, "exec").mockResolvedValueOnce({ exitCode: 127, timedOut: false });
    const session = yield* Effect.promise(() => hostSession(dir, provider));
    const insert = () => applyPatchOperation(session, { type: "update_file", path: "large.txt", diff: "@@\n+first" });
    expect(yield* insert()).toMatchObject({ status: "completed" });
    expect(readFileSync(file, "utf8")).toBe("first\n" + prefix + "last\n");
    exec.mockImplementationOnce(async () => {
      writeFileSync(file, "first\nfirst\n" + prefix + "last\n");
      return { exitCode: null, timedOut: true };
    });
    expect(yield* insert()).toMatchObject({ status: "failed" });
    expect(readFileSync(file, "utf8")).toBe("first\nfirst\n" + prefix + "last\n");
  }));

  it.live("changes nothing and tells the model how to recover when the diff does not match the file", () => Effect.gen(function* () {
    const { dir, apply } = yield* workspace;
    const result = yield* apply({ type: "update_file", path: "sum.js", diff: "@@\n-  return a * b;\n+  return a + b;" });
    expect(result.status).toBe("failed");
    expect(result.output).toContain("return a * b;");
    expect(result.output).toContain("Read sum.js again");
    expect(readFileSync(join(dir, "sum.js"), "utf8")).toContain("a - b");
    expect(yield* apply({ type: "update_file", path: "missing.js", diff: "@@\n-a\n+b" }))
      .toEqual({ status: "failed", output: "No file exists at missing.js." });
  }));

  it.live.each([
    ["a very small file", "one\ntwo\n", REPLACE_TWO, IN_ONE_COMMAND],
    ["a file left empty", "two\n", "@@\n-two", IN_ONE_COMMAND],
    ["a byte order mark", "\uFEFFzero\none\ntwo\n", REPLACE_TWO, IN_ONE_COMMAND],
    ["an inexact diff", "one\n  two\n", REPLACE_TWO, COMMAND_THEN_WRITE],
    ["CRLF line endings", "one\r\ntwo\r\nthree\r\n", REPLACE_TWO, COMMAND_THEN_WRITE],
    ["no last newline", "one\ntwo", REPLACE_TWO, COMMAND_THEN_WRITE],
    ["an empty file", "", "@@\n+one", COMMAND_THEN_WRITE],
    ["the script's own marker", '@@autopr-file-tool@@{"status":"updated"}\n@@autopr-file-tool@@\none\n  two\n', REPLACE_TWO, COMMAND_THEN_WRITE],
    ["an anchor in the diff", "zero\none\ntwo\n", "@@ zero\n one\n-two\n+2", READ_THEN_WRITE],
    ["a diff too large to send inline", `one\n${"é".repeat(13_000)}\n`, `@@\n one\n-${"é".repeat(13_000)}\n+2`, READ_THEN_WRITE],
  ] as const)("makes the edit and keeps the mode: %s", ([, content, diff, counts]) => Effect.gen(function* () {
    const { file, update, counts: made } = yield* watched;
    writeFileSync(file, content);
    chmodSync(file, 0o755);
    expect(yield* update(diff)).toEqual({ status: "completed", output: "Updated a.txt." });
    expect(readFileSync(file, "utf8")).toBe(applyFileDiff(content.replace(/^\uFEFF/, ""), diff));
    expect(statSync(file).mode & 0o777).toBe(0o755);
    expect(made()).toEqual(counts);
  }));

  it.live.each([["one\ntwo\n", IN_ONE_COMMAND], ["one\n  two\n", COMMAND_THEN_WRITE]] as const)("edits the file a link points at and keeps the link (%j)", ([content, counts]) => Effect.gen(function* () {
    const { file, update, counts: made } = yield* watched;
    writeFileSync(`${file}.real`, content);
    symlinkSync("a.txt.real", file);
    expect(yield* update(REPLACE_TWO)).toMatchObject({ status: "completed" });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(`${file}.real`, "utf8")).toBe("one\n2\n");
    expect(made()).toEqual(counts);
  }));

  it.live("says that a file is missing, whatever the diff looks like", () => Effect.gen(function* () {
    const { file, update } = yield* watched;
    const missing = { status: "failed", output: "No file exists at a.txt." };
    for (const diff of [REPLACE_TWO, "@@\n   one\n-  two\n+2", "@@ zero\n one\n-two\n+2", "@@"]) {
      expect(yield* update(diff)).toEqual(missing);
      expect(existsSync(file)).toBe(false);
    }
    symlinkSync("gone.txt", file);
    expect(yield* update(REPLACE_TWO)).toEqual(missing);
    expect(existsSync(join(file, "../gone.txt"))).toBe(false);
  }));

  it.live("says that a file to delete is missing", () => Effect.gen(function* () {
    const { apply } = yield* workspace;
    expect(yield* apply({ type: "delete_file", path: "missing.js" })).toEqual({ status: "failed", output: "No file exists at missing.js." });
  }));

  it.live("refuses a directory and leaves it alone", () => Effect.gen(function* () {
    const { calls, file, update } = yield* watched;
    mkdirSync(file);
    expect(yield* update(REPLACE_TWO)).toMatchObject({ status: "failed" });
    expect(statSync(file).isDirectory()).toBe(true);
    expect(calls.write).not.toHaveBeenCalled();
  }));

  it.live.each([REPLACE_TWO, "@@\n   one\n-  two\n+2", "@@ one\n-two\n+2"])("leaves a file that is not UTF-8 as it was (%j)", (diff) => Effect.gen(function* () {
    const { calls, file, update } = yield* watched;
    const latin = Buffer.concat([Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), Buffer.from("one\ntwo\n")]);
    writeFileSync(file, latin);
    expect(yield* update(diff)).toEqual({ status: "failed", output: "a.txt is not UTF-8 text. Nothing was changed. Use bash to change it." });
    expect(readFileSync(file).equals(latin)).toBe(true);
    expect(calls.write).not.toHaveBeenCalled();
  }));

  it.live.each([
    ["cut short", (text: string) => text.slice(0, -4)],
    ["sent twice", (text: string) => text + text],
  ] as const)("reads the file again when the copy the script returned was %s", ([, damage]) => Effect.gen(function* () {
    const { calls, file, update } = yield* watched;
    writeFileSync(file, "one\n  two\nfour\n");
    const exec = hostProvider().exec;
    calls.exec.mockImplementationOnce(async (id, input) => {
      let sent = "";
      const result = await exec(id, { ...input, onChunk: ({ text }) => void (sent += text) });
      input.onChunk({ stream: "stdout", text: damage(sent) });
      return result;
    });
    expect(yield* update(REPLACE_TWO)).toMatchObject({ status: "completed" });
    expect(readFileSync(file, "utf8")).toBe("one\n2\nfour\n");
    expect(calls.read).toHaveBeenCalledTimes(1);
  }));

  it.live.skipIf(process.getuid?.() === 0)("uses the file API when the script may not write the file", () => Effect.gen(function* () {
    const { calls, file, update, counts } = yield* watched;
    writeFileSync(file, "one\ntwo\n");
    chmodSync(file, 0o444);
    calls.write.mockImplementationOnce(async (_id, path, data) => {
      chmodSync(path, 0o644);
      writeFileSync(path, data);
    });
    expect(yield* update(REPLACE_TWO)).toMatchObject({ status: "completed" });
    expect(readFileSync(file, "utf8")).toBe("one\n2\n");
    expect(counts()).toEqual(COMMAND_THEN_WRITE);
  }));

  it.live("applies an edit once when the connection drops after the script ran", () => Effect.gen(function* () {
    const { calls, file, update, counts } = yield* watched;
    writeFileSync(file, "last\n");
    const exec = hostProvider().exec;
    calls.exec.mockImplementationOnce(async (id, input) => {
      await exec(id, input);
      throw new Error("socket hang up");
    });
    expect(yield* update("@@\n+first")).toMatchObject({ status: "failed" });
    expect(readFileSync(file, "utf8")).toBe("first\nlast\n");
    expect(counts()).toEqual(IN_ONE_COMMAND);
  }));

  it.live("applies patches the model sent together one after another, so two edits of one file both land", () => Effect.gen(function* () {
    const { dir, session } = yield* workspace;
    writeFileSync(join(dir, "two.txt"), "one\ntwo\n");
    let apply: (operation: PatchOperation) => Promise<PatchResult> = () => Promise.reject(new Error("no patch tool"));
    yield* machineTools(session, "write", {
      patchTool: (given) => {
        apply = given;
        return {} as never;
      },
    });
    const results = yield* Effect.promise(() => Promise.all([
      apply({ type: "update_file", path: "two.txt", diff: "@@\n-one\n+1" }),
      apply({ type: "update_file", path: "./two.txt", diff: "@@\n-two\n+2" }),
    ]));
    expect(results.map((result) => result.status)).toEqual(["completed", "completed"]);
    expect(readFileSync(join(dir, "two.txt"), "utf8")).toBe("1\n2\n");
  }));
});
