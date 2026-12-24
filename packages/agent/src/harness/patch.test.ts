import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "@effect/vitest";
import type { PatchOperation } from "@autopr/shared/patch";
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
