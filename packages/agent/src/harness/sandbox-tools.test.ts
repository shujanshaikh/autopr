import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseMachineToolText } from "@autopr/shared/machine-tool-parts";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { describe, expect, it } from "vite-plus/test";

import { hostProvider, hostSession } from "../test/host";
import { OUTPUT_BYTES, READ_LINES } from "./sandbox-tools";
import { machineTools } from "./tools";

type Executable = { execute: (input: unknown, options: object) => Promise<{ text: string }> };

function counted(calls: string[]): Provider {
  const base = hostProvider();
  const files = base.files;
  const track = <A extends unknown[], R>(name: string, call: (...args: A) => R) => (...args: A) => {
    calls.push(name);
    return call(...args);
  };
  return {
    ...base,
    exec: track("exec", base.exec.bind(base)),
    files: {
      ...files,
      read: track("read", files.read.bind(files)),
      write: track("write", files.write.bind(files)),
      stat: track("stat", files.stat.bind(files)),
      list: track("list", files.list.bind(files)),
      mkdir: track("mkdir", files.mkdir.bind(files)),
      remove: track("remove", files.remove.bind(files)),
    },
  };
}

async function machine(access: "read" | "write" = "write") {
  const dir = mkdtempSync(join(tmpdir(), "autopr-tools-"));
  const calls: string[] = [];
  const session = await hostSession(dir, counted(calls));
  const tools = machineTools(session, access);
  const call = async (name: string, input: unknown) => {
    calls.length = 0;
    const { text } = await (tools[name] as unknown as Executable).execute(input, { toolCallId: "call-1", messages: [] });
    return { text, parsed: parseMachineToolText({ text }), calls: [...calls] };
  };
  return { dir, call, tools };
}

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

describe("read_file", () => {
  it("reads numbered lines with one call to the machine, whatever the path's depth", async () => {
    const { dir, call } = await machine();
    mkdirSync(join(dir, "src/components/thread"), { recursive: true });
    writeFileSync(join(dir, "src/components/thread/view.tsx"), "one\ntwo\n");

    const read = await call("read_file", { path: "src/components/thread/view.tsx" });

    expect(read.calls).toEqual(["exec"]);
    expect(read.text).toMatch(/^OK \d+\.\ds\noutput:\nsha=[0-9a-f]{64} lines=3 nextOffset=end\n1: one\n2: two\n3: \n$/);
    expect(read.text).toContain(`sha=${createHash("sha256").update("one\ntwo\n").digest("hex")}`);
    expect(read.parsed).toEqual({ ok: true, body: "1: one\n2: two\n3: " });
  });

  it(`shows ${READ_LINES} lines at once and continues from nextOffset`, async () => {
    const { dir, call } = await machine();
    writeFileSync(join(dir, "long.txt"), numbered(READ_LINES + 5));

    const first = await call("read_file", { path: "long.txt" });
    expect(first.text).toContain(`\n${READ_LINES}: line ${READ_LINES}\n[more lines; use read_file with nextOffset as offset]`);
    expect(first.text).toContain(`lines=${READ_LINES + 5} nextOffset=${READ_LINES}\n`);

    const rest = await call("read_file", { path: "long.txt", offset: READ_LINES });
    expect(rest.parsed?.body).toBe(Array.from({ length: 5 }, (_, index) => `${READ_LINES + index + 1}: line ${READ_LINES + index + 1}`).join("\n"));

    const two = await call("read_file", { path: "long.txt", offset: 10, limit: 2 });
    expect(two.parsed?.body).toBe("11: line 11\n12: line 12\n[more lines; use read_file with nextOffset as offset]");
  });

  it("stops at the output budget and points at the next line", async () => {
    const { dir, call } = await machine();
    writeFileSync(join(dir, "wide.txt"), Array.from({ length: 500 }, () => "x".repeat(200)).join("\n"));

    const read = await call("read_file", { path: "wide.txt" });
    const next = Number(/nextOffset=(\d+)/.exec(read.text)?.[1]);

    expect(Buffer.byteLength(read.text)).toBeLessThan(OUTPUT_BYTES);
    expect(next).toBeGreaterThan(200);
    expect(next).toBeLessThan(500);
    expect(read.text).toContain(`\n${next}: x`);
  });

  it("explains missing, binary, directory and outside paths", async () => {
    const { dir, call } = await machine();
    writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 159, 146, 150]));
    mkdirSync(join(dir, "src"));

    expect((await call("read_file", { path: "nope.ts" })).parsed).toEqual({ ok: false, body: "No file exists at nope.ts." });
    expect((await call("read_file", { path: "blob.bin" })).text).toContain("binary file; size=4 bytes; sha=");
    expect((await call("read_file", { path: "src" })).parsed?.body).toContain("src is a directory");
    const outside = await call("read_file", { path: "../etc/passwd" });
    expect(outside.parsed).toMatchObject({ ok: false, body: expect.stringContaining("is outside") });
    expect(outside.calls).toEqual([]);
  });
});

describe("edit_file", () => {
  it("replaces the one match with one call to the machine", async () => {
    const { dir, call } = await machine();
    writeFileSync(join(dir, "sum.js"), "﻿export const sum = (a, b) => a - b;\n");

    const edit = await call("edit_file", { path: "sum.js", find: "a - b", replace: "a + b" });

    expect(edit.calls).toEqual(["exec"]);
    expect(edit.parsed).toEqual({ ok: true, body: "One exact match replaced." });
    expect(readFileSync(join(dir, "sum.js"), "utf8")).toBe("﻿export const sum = (a, b) => a + b;\n");
  });

  it("changes nothing when find is missing or repeats, and names the lines it matched", async () => {
    const { dir, call } = await machine();
    writeFileSync(join(dir, "twice.txt"), "same\nother\nsame\n");

    expect((await call("edit_file", { path: "twice.txt", find: "same", replace: "x" })).parsed).toEqual({
      ok: false,
      body: "Edit failed at twice.txt. find matches on lines 1, 3. Add surrounding lines to find so it matches exactly once.",
    });
    expect((await call("edit_file", { path: "twice.txt", find: "absent", replace: "x" })).parsed?.body).toContain("find is not in the file");
    expect((await call("edit_file", { path: "gone.txt", find: "a", replace: "b" })).parsed?.body).toBe("No file exists at gone.txt.");
    expect(readFileSync(join(dir, "twice.txt"), "utf8")).toBe("same\nother\nsame\n");
  });

  it("sends a large replacement on stdin", async () => {
    const { dir, call } = await machine();
    writeFileSync(join(dir, "big.txt"), "start\nPLACEHOLDER\nend\n");
    const replacement = "y".repeat(100_000);

    const edit = await call("edit_file", { path: "big.txt", find: "PLACEHOLDER", replace: replacement });

    expect(edit.parsed).toEqual({ ok: true, body: "One exact match replaced." });
    expect(readFileSync(join(dir, "big.txt"), "utf8")).toBe(`start\n${replacement}\nend\n`);
  });
});

describe("write_file", () => {
  it("writes the file without a command or a stat of each folder", async () => {
    const { dir, call } = await machine();

    const write = await call("write_file", { path: "src/deep/new.ts", content: "export {};\n" });

    expect(write.parsed).toEqual({ ok: true, body: "File written." });
    expect(write.calls).not.toContain("exec");
    expect(write.calls).not.toContain("stat");
    expect(readFileSync(join(dir, "src/deep/new.ts"), "utf8")).toBe("export {};\n");
  });
});

describe("run", () => {
  it("runs in the repository with one call to the machine and reports the exit status", async () => {
    const { dir, call } = await machine();
    mkdirSync(join(dir, "pkg"));

    const ok = await call("run", { command: "pwd" });
    expect(ok.calls).toEqual(["exec"]);
    expect(ok.text).toMatch(new RegExp(`^OK exit=0 \\d+\\.\\ds cwd=${dir}\\noutput:\\n`));
    expect(ok.parsed?.body).toBe(dir);

    expect((await call("run", { command: "pwd", cwd: "pkg" })).parsed?.body).toBe(join(dir, "pkg"));

    const failed = await call("run", { command: "echo boom; exit 3" });
    expect(failed.text).toMatch(/^FAILED exit=3 /);
    expect(failed.parsed?.body).toBe("boom\n\nCommand exited with status 3. Inspect the output and correct the command before retrying.");

    expect((await call("run", { command: "pwd", cwd: "/" })).parsed?.body).toContain("is outside");
  });

  it("keeps the start and end of long output and saves all of it on the machine", async () => {
    const { call } = await machine();

    const run = await call("run", { command: "for i in $(seq 1 20000); do echo \"line $i\"; done" });
    const saved = /full output is in (\S+),/.exec(run.text)?.[1];

    expect(Buffer.byteLength(run.text)).toBeLessThan(OUTPUT_BYTES);
    expect(run.parsed?.body).toMatch(/^line 1\nline 2\n/);
    expect(run.parsed?.body).toContain("line 20000");
    expect(saved).toBeDefined();
    expect(readFileSync(saved!, "utf8").split("\n")).toHaveLength(20_001);
    rmSync(saved!);
  });

  it("gives a read-only machine no file-changing tools", async () => {
    const { tools } = await machine("read");
    expect(Object.keys(tools)).toEqual(["run", "read_file", "start_process", "process_logs", "stop_process"]);
  });
});
