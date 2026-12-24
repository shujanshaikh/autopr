import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "@effect/vitest";
import type { MachineToolOutput } from "@autopr/shared/deferred-tool-content";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { asSchema } from "ai";
import { Effect } from "effect";
import { describe, expect, onTestFinished } from "vite-plus/test";

import { hostProvider, hostSession } from "../test/host";
import { OUTPUT_BYTES, OUTPUT_LINES } from "./guest";
import { machineTools } from "./tools";

type Options = { toolCallId: string; messages: [] };
type Executable = {
  inputSchema: Parameters<typeof asSchema>[0];
  execute: (input: unknown, options: Options) => Promise<MachineToolOutput>;
  toModelOutput: (result: { toolCallId: string; input: unknown; output: MachineToolOutput }) => unknown;
};

function counted(calls: string[]): Provider {
  const base = hostProvider();
  const track = <A extends unknown[], R>(name: string, call: (...args: A) => R) => (...args: A) => {
    calls.push(name);
    return call(...args);
  };
  return {
    ...base,
    exec: track("exec", base.exec.bind(base)),
    files: {
      ...base.files,
      read: track("read", base.files.read.bind(base.files)),
      write: track("write", base.files.write.bind(base.files)),
      stat: track("stat", base.files.stat.bind(base.files)),
    },
  };
}

const machine = Effect.gen(function* () {
  const dir = mkdtempSync(join(tmpdir(), "autopr-tools-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const calls: string[] = [];
  const tools = yield* machineTools(yield* Effect.promise(() => hostSession(dir, counted(calls))));
  const call = (name: string, input: unknown, toolCallId = "call-1") => Effect.promise(async () => {
    calls.length = 0;
    const tool = tools[name] as unknown as Executable;
    const valid = await asSchema(tool.inputSchema).validate!(input);
    if (!valid.success) throw valid.error;
    const output = await tool.execute(valid.value, { toolCallId, messages: [] });
    return { ...output, calls: [...calls], shown: tool.toModelOutput({ toolCallId, input, output }) };
  });
  const write = (path: string, content: string | Uint8Array) => writeFileSync(join(dir, path), content);
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  return { dir, call, write, read };
});

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

function png(width: number, height: number) {
  const bytes = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

describe("read", () => {
  it.live("returns the file as it is with one call to the machine", () => Effect.gen(function* () {
    const { dir, call } = yield* machine;
    mkdirSync(join(dir, "src/deep"), { recursive: true });
    writeFileSync(join(dir, "src/deep/view.tsx"), "one\n  two\n");
    expect(yield* call("read", { path: "src/deep/view.tsx" })).toMatchObject({ ok: true, text: "one\n  two", calls: ["exec"] });
  }));

  it.live("stops at its line limit and continues from the offset it names", () => Effect.gen(function* () {
    const { call, write } = yield* machine;
    write("long.txt", numbered(OUTPUT_LINES + 5));
    const first = yield* call("read", { path: "long.txt" });
    expect(first.text).toContain(`\nline ${OUTPUT_LINES}\n\n[Showing lines 1-${OUTPUT_LINES} of ${OUTPUT_LINES + 5}. Use offset=${OUTPUT_LINES + 1} to continue.]`);
    expect((yield* call("read", { path: "long.txt", offset: OUTPUT_LINES + 1 })).text).toBe(numbered(OUTPUT_LINES + 5).split("\n").slice(-5).join("\n"));
    expect((yield* call("read", { path: "long.txt", offset: 3, limit: 2 })).text).toMatch(/^line 3\nline 4\n\n\[Showing lines 3-4 of /);
    expect(yield* call("read", { path: "long.txt", offset: 9_999 })).toMatchObject({ ok: false, text: expect.stringContaining("past the end") });
  }));

  it.live("stops at its byte limit, and explains how to read a line that is too long", () => Effect.gen(function* () {
    const { call, write } = yield* machine;
    write("wide.txt", Array.from({ length: 500 }, () => "x".repeat(200)).join("\n"));
    const wide = yield* call("read", { path: "wide.txt" });
    expect(Buffer.byteLength(wide.text)).toBeLessThan(OUTPUT_BYTES + 200);
    expect(wide.text).toMatch(/\[Showing lines 1-\d+ of 500\. Use offset=\d+ to continue\.\]$/);
    write("min.js", "x".repeat(OUTPUT_BYTES + 10));
    expect((yield* call("read", { path: "min.js" })).text).toContain("sed -n '1p' min.js | head -c");
  }));

  it.live("refuses a missing file, a directory and binary content", () => Effect.gen(function* () {
    const { dir, call, write } = yield* machine;
    mkdirSync(join(dir, "src"));
    write("blob.bin", Buffer.from([0, 159, 146, 150]));
    expect(yield* call("read", { path: "nope.ts" })).toMatchObject({ ok: false, text: expect.stringContaining("ENOENT"), shown: { type: "error-text" } });
    expect(yield* call("read", { path: "src" })).toMatchObject({ ok: false, text: expect.stringContaining("is a directory") });
    expect(yield* call("read", { path: "blob.bin" })).toMatchObject({ ok: false, text: expect.stringContaining("not UTF-8 text") });
  }));

  it.live("still reads when the project's environment sets NODE_OPTIONS", () => Effect.gen(function* () {
    const { call, write } = yield* machine;
    write("a.txt", "one\n");
    process.env.NODE_OPTIONS = "--require ./missing-preload.js";
    const read = yield* call("read", { path: "a.txt" }).pipe(Effect.ensuring(Effect.sync(() => delete process.env.NODE_OPTIONS)));
    expect(read).toMatchObject({ ok: true, text: "one" });
  }));

  it.live("shows the model an image, and keeps its bytes out of the saved result", () => Effect.gen(function* () {
    const { call, write } = yield* machine;
    write("shot.png", png(1280, 800));
    const read = yield* call("read", { path: "shot.png" });
    expect(read).toMatchObject({ ok: true, text: "Image shot.png (image/png, 1280x800)" });
    expect(read.shown).toMatchObject({ type: "content", value: [{ type: "text" }, { type: "file", mediaType: "image/png" }] });
  }));

  it.live("refuses an image the provider would reject", () => Effect.gen(function* () {
    const { call, write } = yield* machine;
    write("page.png", png(1280, 9_000));
    write("fake.png", "not an image, whatever its name says it is");
    expect(yield* call("read", { path: "page.png" })).toMatchObject({ ok: false, text: expect.stringContaining("Scale or crop it") });
    expect(yield* call("read", { path: "fake.png" })).toMatchObject({ ok: false, text: expect.stringContaining("not a readable") });
  }));
});

describe("edit", () => {
  it.live("makes several changes to a file in one call to the machine", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("sum.js", "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    const edit = yield* call("edit", { path: "sum.js", edits: [{ oldText: "c = 3", newText: "c = 30" }, { oldText: "a = 1", newText: "a = 10\nconst z = 0" }] });
    expect(edit).toMatchObject({ ok: true, text: "Edited sum.js: 2 replacements.", calls: ["exec"] });
    expect(read("sum.js")).toBe("const a = 10\nconst z = 0;\nconst b = 2;\nconst c = 30;\n");
  }));

  it.live("changes nothing when an edit is missing, repeats, overlaps or has no effect", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("twice.txt", "same\nother\nsame\n");
    const failing = (...edits: object[]) => Effect.map(call("edit", { path: "twice.txt", edits }), ({ ok, text }) => ok ? "applied" : text);
    const fine = { oldText: "other", newText: "changed" };
    expect(yield* failing(fine, { oldText: "same", newText: "x" })).toContain("edits[1].oldText matches on lines 1, 3");
    expect(yield* failing(fine, { oldText: "same \n", newText: "x" })).toContain("edits[1].oldText matches on lines 1, 3");
    expect(yield* failing(fine, { oldText: "absent", newText: "x" })).toContain("edits[1].oldText was not found");
    expect(yield* failing(fine, { oldText: "other\nsame", newText: "x" })).toContain("overlap");
    expect(yield* failing({ oldText: "other", newText: "other" })).toContain("changes nothing");
    expect(yield* failing()).toContain("edits is empty");
    expect(read("twice.txt")).toBe("same\nother\nsame\n");
  }));

  it.live("finds text whose quotes, dashes or trailing spaces differ, and rewrites only those lines", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("note.md", "keep “this”  \nsay “hello” — now  \nkeep – that\n");
    expect(yield* call("edit", { path: "note.md", edits: [{ oldText: "say \"hello\" - now\n", newText: "say bye\n" }] })).toMatchObject({ ok: true });
    expect(read("note.md")).toBe("keep “this”  \nsay bye\nkeep – that\n");
  }));

  it.live("maps a loose match across trimmed lines and combining marks back to the original text", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("note.txt", "\uFEFFﬁrst  \r\nkeep \t\r\none  \r\ncafe\u0301 too\r\n");
    expect(yield* call("edit", { path: "note.txt", edits: [{ oldText: "one\ncafé", newText: "1\n2" }] })).toMatchObject({ ok: true });
    expect(read("note.txt")).toBe("\uFEFFﬁrst  \r\nkeep \t\r\n1\r\n2 too\r\n");
  }));

  it.live("leaves the rest of a line alone when it matched text loosely", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("a.js", "const a = { title: “Don’t stop”, unit: “½ ﬁne… 10²” };  \nlet counter = 1;\n");
    expect(yield* call("edit", { path: "a.js", edits: [{ oldText: "title: \"Don't stop\"", newText: "title: \"Go\"" }] })).toMatchObject({ ok: true });
    expect(read("a.js")).toBe("const a = { title: \"Go\", unit: “½ ﬁne… 10²” };  \nlet counter = 1;\n");
    for (const oldText of ["let count ", "unit: \"1"]) {
      expect(yield* call("edit", { path: "a.js", edits: [{ oldText, newText: "x" }] })).toMatchObject({ ok: false, text: expect.stringContaining("was not found") });
    }
  }));

  it.live("keeps a file's line endings and byte order mark", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("win.txt", "﻿one\r\ntwo\r\nthree\r\n");
    yield* call("edit", { path: "win.txt", edits: [{ oldText: "one\ntwo\n", newText: "1\n2\n" }] });
    expect(read("win.txt")).toBe("﻿1\r\n2\r\nthree\r\n");
    write("mixed.txt", "one\r\ntwo\nthree\n");
    yield* call("edit", { path: "mixed.txt", edits: [{ oldText: "three", newText: "3" }] });
    expect(read("mixed.txt")).toBe("one\r\ntwo\n3\n");
  }));

  it.live("accepts the shapes models send by mistake", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("a.txt", "one two three\n");
    yield* call("edit", { path: "a.txt", edits: JSON.stringify([{ oldText: "one", newText: "1" }]) });
    yield* call("edit", { path: "a.txt", edits: { oldText: "two", newText: "2" } });
    yield* call("edit", { path: "a.txt", oldText: "three", newText: "3" });
    expect(read("a.txt")).toBe("1 2 3\n");
  }));

  it.live("applies edits of one file that were sent together one after another", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("many.txt", numbered(6));
    const results = yield* Effect.forEach([1, 2, 3, 4, 5, 6], (line) =>
      call("edit", { path: "many.txt", edits: [{ oldText: `line ${line}`, newText: `done ${line}` }] }, `call-${line}`), { concurrency: "unbounded" });
    expect(results.every((result) => result.ok)).toBe(true);
    expect(read("many.txt")).toBe(numbered(6).replaceAll("line", "done"));
  }));

  it.live("sends a large replacement whole", () => Effect.gen(function* () {
    const { call, write, read } = yield* machine;
    write("big.txt", "start\nPLACEHOLDER\nend\n");
    const newText = "y".repeat(100_000);
    expect(yield* call("edit", { path: "big.txt", edits: [{ oldText: "PLACEHOLDER", newText }] })).toMatchObject({ ok: true });
    expect(read("big.txt")).toBe(`start\n${newText}\nend\n`);
  }));
});

describe("write", () => {
  it.live("creates a file and its folders without running a command", () => Effect.gen(function* () {
    const { call, read } = yield* machine;
    const write = yield* call("write", { path: "src/deep/new.ts", content: "export {};\n" });
    expect(write).toMatchObject({ ok: true, text: "Wrote 11 bytes to src/deep/new.ts." });
    expect(write.calls).not.toContain("exec");
    expect(write.calls).not.toContain("stat");
    expect(read("src/deep/new.ts")).toBe("export {};\n");
  }));
});

describe("bash", () => {
  it.live("runs in the repository with one call to the machine and reports a failing exit", () => Effect.gen(function* () {
    const { dir, call } = yield* machine;
    mkdirSync(join(dir, "pkg"));
    expect(yield* call("bash", { command: "pwd" })).toMatchObject({ ok: true, text: dir, calls: ["exec"] });
    expect(yield* call("bash", { command: "pwd", cwd: "pkg" })).toMatchObject({ text: join(dir, "pkg") });
    expect(yield* call("bash", { command: "true" })).toMatchObject({ ok: true, text: "", shown: { type: "text", value: "(no output)" } });
    expect(yield* call("bash", { command: "echo boom; exit 3" })).toMatchObject({
      ok: false,
      text: "boom\n\nThe command exited with code 3.",
      shown: { type: "error-text" },
    });
  }));

  it.live("stops a command at its timeout", () => Effect.gen(function* () {
    const { call } = yield* machine;
    expect(yield* call("bash", { command: "echo started; sleep 20", timeout: 1 })).toMatchObject({ ok: false, text: expect.stringMatching(/^started\n\nThe command timed out after 1 seconds/) });
  }));

  it.live("shows the end of long output, where errors are, and saves all of it", () => Effect.gen(function* () {
    const { call } = yield* machine;
    const { text } = yield* call("bash", { command: "seq 1 20000" });
    const saved = /\[Showing lines 18001-20000 of 20000\. Full output: (\S+)\]$/.exec(text)?.[1];
    expect(text.startsWith("18001\n")).toBe(true);
    expect(readFileSync(saved!, "utf8").split("\n")).toHaveLength(20_001);
    rmSync(saved!);
  }));
});

describe("bash output above what the worker keeps", () => {
  it.live("says that part of it is missing", () => Effect.gen(function* () {
    const { call } = yield* machine;
    const { text } = yield* call("bash", { command: "seq 1 1000000" });
    expect(text).toContain("\n1000000\n");
    expect(text).toContain("The output passed 4 MB, so part of it is missing");
    rmSync(/saved output: (\S+)\. To keep/.exec(text)![1]!);
  }));
});

describe("machineTools", () => {
  const names = (access: "read" | "write", patch = false) => Effect.promise(() => hostSession(tmpdir())).pipe(
    Effect.flatMap((session) => machineTools(session, access, patch ? { patchTool: () => ({ description: "patch" }) as never } : undefined)),
    Effect.map((tools) => Object.keys(tools).sort()),
  );

  it.live("gives each kind of agent only the tools it may use", () => Effect.gen(function* () {
    const processes = ["process_logs", "read", "start_process", "stop_process"];
    expect(yield* names("write")).toEqual(["bash", "edit", ...processes, "write"]);
    expect(yield* names("write", true)).toEqual(["apply_patch", "bash", ...processes]);
    expect(yield* names("read", true)).toEqual(["bash", ...processes]);
  }));
});
