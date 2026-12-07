import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { hostSession } from "../test/host";
import { applyPatchOperation } from "./patch";
import { machineTools } from "./tools";

async function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "autopr-patch-"));
  writeFileSync(join(dir, "sum.js"), "export function sum(a, b) {\n  return a - b;\n}\n");
  return { dir, session: await hostSession(dir) };
}

describe("applyPatchOperation", () => {
  it("updates, creates and deletes files on the machine", async () => {
    const { dir, session } = await workspace();

    expect(await applyPatchOperation(session, { type: "update_file", path: "sum.js", diff: "@@\n export function sum(a, b) {\n-  return a - b;\n+  return a + b;\n }" }))
      .toEqual({ status: "completed", output: "Updated sum.js." });
    expect(readFileSync(join(dir, "sum.js"), "utf8")).toBe("export function sum(a, b) {\n  return a + b;\n}\n");

    expect(await applyPatchOperation(session, { type: "create_file", path: "lib/deep/new.js", diff: "+export const one = 1;" }))
      .toMatchObject({ status: "completed" });
    expect(readFileSync(join(dir, "lib/deep/new.js"), "utf8")).toBe("export const one = 1;\n");

    expect(await applyPatchOperation(session, { type: "delete_file", path: "lib/deep/new.js" })).toMatchObject({ status: "completed" });
    expect(existsSync(join(dir, "lib/deep/new.js"))).toBe(false);
  });

  it("changes nothing and tells the model how to recover when the diff does not match the file", async () => {
    const { dir, session } = await workspace();
    const result = await applyPatchOperation(session, { type: "update_file", path: "sum.js", diff: "@@\n-  return a * b;\n+  return a + b;" });
    expect(result.status).toBe("failed");
    expect(result.output).toContain("return a * b;");
    expect(result.output).toContain("Read sum.js again");
    expect(readFileSync(join(dir, "sum.js"), "utf8")).toContain("a - b");
    expect(await applyPatchOperation(session, { type: "update_file", path: "missing.js", diff: "@@\n-a\n+b" }))
      .toEqual({ status: "failed", output: "No file exists at missing.js." });
  });
});

describe("machineTools", () => {
  it("applies patches the model sent together one after another, so two edits of one file both land", async () => {
    const { dir, session } = await workspace();
    writeFileSync(join(dir, "two.txt"), "one\ntwo\n");
    const tools = machineTools(session, "write", { patchTool: (apply) => ({ execute: apply }) as never });
    const apply = (tools.apply_patch as unknown as { execute: (operation: unknown) => Promise<{ status: string }> }).execute;
    const results = await Promise.all([
      apply({ type: "update_file", path: "two.txt", diff: "@@\n-one\n+1" }),
      apply({ type: "update_file", path: "two.txt", diff: "@@\n-two\n+2" }),
    ]);
    expect(results.map((result) => result.status)).toEqual(["completed", "completed"]);
    expect(readFileSync(join(dir, "two.txt"), "utf8")).toBe("1\n2\n");
  });

  it("gives a model that edits with patches the patch tool instead of the find-and-replace tools", async () => {
    const { session } = await workspace();
    const patchTool = () => ({ description: "patch" }) as never;
    expect(Object.keys(machineTools(session, "write", { patchTool })).sort()).toEqual(["apply_patch", "process_logs", "read_file", "run", "start_process", "stop_process"]);
    expect(Object.keys(machineTools(session, "write"))).toEqual(expect.arrayContaining(["edit_file", "write_file"]));
    expect(Object.keys(machineTools(session, "read", { patchTool }))).not.toContain("apply_patch");
  });
});
