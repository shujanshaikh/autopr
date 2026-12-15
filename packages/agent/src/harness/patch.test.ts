import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "@effect/vitest";
import type { PatchOperation } from "@autopr/shared/patch";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";

import { hostSession } from "../test/host";
import { applyPatchOperation, type PatchResult } from "./patch";
import { machineTools } from "./tools";

const workspace = Effect.gen(function* () {
  const dir = mkdtempSync(join(tmpdir(), "autopr-patch-"));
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
