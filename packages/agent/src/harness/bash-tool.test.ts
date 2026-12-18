import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "@effect/vitest";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { Effect } from "effect";
import { describe, expect, vi } from "vite-plus/test";

import { bashProvider } from "../sandbox/sdk-attach";
import { hostProvider, hostSession } from "../test/host";
import { memorySession } from "../test/model";
import { bashTool, outputTail } from "./bash-tool";
import { OUTPUT_BYTES, OUTPUT_LINES } from "./guest";
import { machineTool } from "./machine-tool";

vi.mock("node:crypto", { spy: true });

interface RecordedWire {
  readonly calls: string[];
  execOutBytes: number;
  writeBytes: number;
}

function instrumented(base: Provider, wire: RecordedWire): Provider {
  return {
    ...base,
    exec: (id, input) => {
      wire.calls.push("exec");
      return base.exec(id, {
        ...input,
        onChunk: (chunk) => {
          wire.execOutBytes += Buffer.byteLength(chunk.text);
          input.onChunk(chunk);
        },
      });
    },
    files: {
      ...base.files,
      write: (id, path, data, options) => {
        wire.calls.push("write");
        wire.writeBytes += data.byteLength;
        return base.files.write(id, path, data, options);
      },
    },
  };
}

const makeHarness = (wrap: (provider: Provider) => Provider = (provider) => provider) => Effect.gen(function* () {
  const dir = mkdtempSync(join(tmpdir(), "autopr-bash-"));
  const wire: RecordedWire = { calls: [], execOutBytes: 0, writeBytes: 0 };
  const session = yield* Effect.promise(() => hostSession(dir, wrap(instrumented(hostProvider(), wire))));
  const tool = machineTool((effect, signal) => Effect.runPromise(effect, signal ? { signal } : undefined), bashTool(session)).bash!;
  const run = (input: { command: string; cwd?: string; timeout?: number }, abortSignal?: AbortSignal) => Effect.promise(async () => {
    wire.calls.length = 0;
    wire.execOutBytes = 0;
    wire.writeBytes = 0;
    const output = await tool.execute!(input, { toolCallId: "call-1", messages: [], abortSignal, context: {} }) as { ok: boolean; text: string };
    return { ...output, calls: [...wire.calls], execOutBytes: wire.execOutBytes, writeBytes: wire.writeBytes };
  });
  return { dir, run };
});

function expectNoSavedOutput() {
  const ids = vi.mocked(randomUUID).mock.results;
  expect(ids.length).toBeGreaterThan(0);
  for (const id of ids) {
    if (id.type === "return") expect(existsSync(`/tmp/autopr-output/bash-${id.value}.log`)).toBe(false);
  }
}

const waitForExit = (pid: number) => vi.waitFor(() => {
  expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
});

describe("bashTool in-sandbox capture", () => {
  it.live("returns small output identically without calling files.write or leaving temp files", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    vi.mocked(randomUUID).mockClear();
    try {
      expect(yield* run({ command: "printf 'alpha\\nbeta\\n'" })).toMatchObject({
        ok: true,
        text: "alpha\nbeta",
        calls: ["exec"],
        writeBytes: 0,
      });
      expect(yield* run({ command: "printf 'no-newline'" })).toMatchObject({
        ok: true,
        text: "no-newline",
        calls: ["exec"],
        writeBytes: 0,
      });
      expect(yield* run({ command: "printf 'a\\n\\n'" })).toMatchObject({
        ok: true,
        text: "a\n",
        calls: ["exec"],
        writeBytes: 0,
      });
      expect(yield* run({ command: "true" })).toMatchObject({
        ok: true,
        text: "",
        calls: ["exec"],
        writeBytes: 0,
      });
      expectNoSavedOutput();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("keeps oversized output (> 50 KB) inside the sandbox, never calls files.write, and transmits only the bounded tail", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    let savedPath: string | undefined;
    try {
      const result = yield* run({
        command: `node -e 'const pad = "x".repeat(980); for (let i = 1; i <= 520; i++) console.log(String(i).padStart(4, "0") + " " + pad);'`,
      });
      expect(result.ok).toBe(true);
      expect(result.calls).toEqual(["exec"]);
      expect(result.writeBytes).toBe(0);
      expect(result.execOutBytes).toBeLessThanOrEqual(OUTPUT_BYTES + 512);
      const match = /\[Showing lines (\d+)-520 of 520\. Full output: (\/tmp\/autopr-output\/bash-\S+\.log)\]$/.exec(result.text);
      expect(match).not.toBeNull();
      savedPath = match![2]!;
      const full = readFileSync(savedPath, "utf8");
      expect(Buffer.byteLength(full)).toBeGreaterThan(500 * 1_024);
      const expected = outputTail(full);
      expect(result.text).toBe(`${expected.text}\n\n[${expected.notice}. Full output: ${savedPath}]`);
    } finally {
      if (savedPath) rmSync(savedPath, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("handles output exceeding the line limit (> 2000 lines) inside the sandbox", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    let savedPath: string | undefined;
    try {
      const result = yield* run({ command: `seq 1 ${OUTPUT_LINES + 500}` });
      expect(result.ok).toBe(true);
      expect(result.calls).toEqual(["exec"]);
      expect(result.writeBytes).toBe(0);
      expect(result.execOutBytes).toBeLessThanOrEqual(OUTPUT_BYTES + 512);
      const match = new RegExp(`\\[Showing lines 501-${OUTPUT_LINES + 500} of ${OUTPUT_LINES + 500}\\. Full output: (\\S+)\\]$`).exec(result.text);
      expect(match).not.toBeNull();
      savedPath = match![1]!;
      expect(readFileSync(savedPath, "utf8").split("\n")).toHaveLength(OUTPUT_LINES + 501);
    } finally {
      if (savedPath) rmSync(savedPath, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("handles a single long UTF-8 line over 50 KB without corrupting boundary characters", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    let savedPath: string | undefined;
    try {
      const result = yield* run({ command: `node -e 'process.stdout.write("é".repeat(40000))'` });
      expect(result.ok).toBe(true);
      expect(result.calls).toEqual(["exec"]);
      expect(result.writeBytes).toBe(0);
      expect(result.execOutBytes).toBeLessThanOrEqual(OUTPUT_BYTES + 512);
      const match = /\[Showing the last 50 KB of line 1\. Full output: (\S+)\]$/.exec(result.text);
      expect(match).not.toBeNull();
      savedPath = match![1]!;
      expect(result.text.startsWith("\uFFFD")).toBe(false);
      expect(readFileSync(savedPath, "utf8")).toBe("é".repeat(40_000));
    } finally {
      if (savedPath) rmSync(savedPath, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("caps output above 4 MB inside the sandbox while keeping only the bounded tail on the wire", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    let savedPath: string | undefined;
    try {
      const result = yield* run({ command: "seq 1 1000000" });
      expect(result.ok).toBe(true);
      expect(result.calls).toEqual(["exec"]);
      expect(result.writeBytes).toBe(0);
      expect(result.execOutBytes).toBeLessThanOrEqual(OUTPUT_BYTES + 512);
      expect(result.text).toContain("\n1000000\n");
      expect(result.text).toContain("The output passed 4 MB, so part of it is missing");
      savedPath = /saved output: (\S+)\. To keep/.exec(result.text)?.[1];
      expect(savedPath).toBeDefined();
      const saved = readFileSync(savedPath!, "utf8");
      expect(saved.startsWith("1\n2\n")).toBe(true);
      expect(saved).toContain("bytes cut]");
      expect(saved.endsWith("\n1000000\n")).toBe(true);
    } finally {
      if (savedPath) rmSync(savedPath, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("preserves non-zero exit codes, exit 124, stderr-only output, and oversized failing output", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    let savedPath: string | undefined;
    vi.mocked(randomUUID).mockClear();
    try {
      expect(yield* run({ command: "echo 'only stderr' >&2; exit 2" })).toMatchObject({
        ok: false,
        text: "only stderr\n\nThe command exited with code 2.",
        calls: ["exec"],
        writeBytes: 0,
      });
      const combined = yield* run({ command: "echo out-1; echo err-1 >&2; echo out-2" });
      expect(combined).toMatchObject({ ok: true, calls: ["exec"], writeBytes: 0 });
      expect(combined.text.split("\n").sort()).toEqual(["err-1", "out-1", "out-2"]);
      expect(yield* run({ command: "exit 124" })).toMatchObject({
        ok: false,
        text: "The command exited with code 124.",
        calls: ["exec"],
        writeBytes: 0,
      });
      expectNoSavedOutput();

      const bigFail = yield* run({
        command: `node -e 'for (let i = 1; i <= 2500; i++) console.error("err-" + i); process.exitCode = 7;'`,
      });
      expect(bigFail.ok).toBe(false);
      expect(bigFail.calls).toEqual(["exec"]);
      expect(bigFail.writeBytes).toBe(0);
      expect(bigFail.execOutBytes).toBeLessThanOrEqual(OUTPUT_BYTES + 512);
      expect(bigFail.text).toContain("err-2500");
      expect(bigFail.text).toContain("The command exited with code 7.");
      savedPath = /Full output: (\S+)\]/.exec(bigFail.text)?.[1];
      expect(savedPath).toBeDefined();
      expect(readFileSync(savedPath!, "utf8")).toContain("err-1\n");
    } finally {
      if (savedPath) rmSync(savedPath, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("preserves complex shell syntax, heredocs, subshells, large commands, and NODE_OPTIONS", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness((provider) => bashProvider(provider));
    const previousNodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = "--require ./missing-preload.js";
    try {
      const complex = yield* run({
        command: [
          "set -o pipefail",
          "cat <<'EOF'",
          `single 'quotes' "double" $(literal) \`ticks\``,
          "EOF",
          '(cd /tmp && printf "opts=%s\\n" "$NODE_OPTIONS")',
        ].join("\n"),
      });
      expect(complex).toMatchObject({
        ok: true,
        text: `single 'quotes' "double" $(literal) \`ticks\`\nopts=--require ./missing-preload.js`,
        calls: ["exec"],
        writeBytes: 0,
      });

      const padding = "a".repeat(36_000);
      const largeCommand = yield* run({ command: `printf '%s\\n' ${padding} | wc -c | tr -d ' '` });
      expect(largeCommand).toMatchObject({
        ok: true,
        text: "36001",
        calls: ["exec"],
        writeBytes: 0,
      });
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("leaves time for the runner to save output at the default ten-minute limit", () => Effect.gen(function* () {
    let deadlineMs: number | undefined;
    const { dir, run } = yield* makeHarness((provider) => ({
      ...provider,
      exec: (id, input) => {
        deadlineMs = input.timeoutMs;
        return provider.exec(id, input);
      },
    }));
    try {
      expect((yield* run({ command: "true" })).ok).toBe(true);
      expect(deadlineMs).toBe(605_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("saves oversized partial output on timeout without round-tripping it", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    let savedPath: string | undefined;
    try {
      const result = yield* run({
        command: `node -e 'for (let i = 1; i <= 2500; i++) console.log("step-" + i + " " + "z".repeat(40));'; sleep 20`,
        timeout: 1,
      });
      expect(result.ok).toBe(false);
      expect(result.calls).toEqual(["exec"]);
      expect(result.writeBytes).toBe(0);
      expect(result.execOutBytes).toBeLessThanOrEqual(OUTPUT_BYTES + 512);
      expect(result.text).toContain("step-2500");
      expect(result.text).toContain("The command timed out after 1 seconds");
      savedPath = /Full output: (\S+)\]/.exec(result.text)?.[1];
      expect(savedPath).toBeDefined();
      const saved = readFileSync(savedPath!, "utf8");
      expect(saved).toContain("step-1 ");
    } finally {
      if (savedPath) rmSync(savedPath, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("kills orphaned background processes in the command's process group on timeout", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    let backgroundPid: number | undefined;
    try {
      const result = yield* run({
        command: "sleep 30 & echo $!",
        timeout: 1,
      });
      expect(result.ok).toBe(false);
      expect(result.text).toContain("The command timed out after 1 seconds");
      const match = /^(\d+)/m.exec(result.text);
      expect(match).not.toBeNull();
      backgroundPid = Number(match![1]);
      expect(Number.isInteger(backgroundPid) && backgroundPid > 0).toBe(true);
      yield* Effect.promise(() => waitForExit(backgroundPid!));
    } finally {
      if (backgroundPid) {
        try {
          process.kill(backgroundPid, "SIGKILL");
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("stops promptly when aborted without leaving temp files behind", () => Effect.gen(function* () {
    const { dir, run } = yield* makeHarness();
    vi.mocked(randomUUID).mockClear();
    const controller = new AbortController();
    const pidFile = join(dir, "child.pid");
    const timer = setInterval(() => {
      if (existsSync(pidFile)) controller.abort();
    }, 20);
    const started = Date.now();
    try {
      const outcome = yield* run({ command: "sleep 20 & echo $! > child.pid", timeout: 30 }, controller.signal).pipe(Effect.exit);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(outcome._tag).toBe("Failure");
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      yield* Effect.promise(() => waitForExit(pid));
      expectNoSavedOutput();
    } finally {
      clearInterval(timer);
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("runs directly when Node cannot start but never retries a command that exited 127", () => Effect.gen(function* () {
    let attempts = 0;
    const { dir, run } = yield* makeHarness((provider) => ({
      ...provider,
      exec: (id, input) => {
        attempts++;
        if (attempts === 1) return Promise.resolve({ exitCode: 127, timedOut: false });
        return provider.exec(id, input);
      },
    }));
    try {
      expect(yield* run({ command: "printf recovered" })).toMatchObject({ ok: true, text: "recovered" });
      expect(attempts).toBe(2);
      expect(yield* run({ command: "printf once; exit 127" })).toMatchObject({ ok: false });
      expect(attempts).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));

  it.live("falls back cleanly on memory sandboxes and when the runner cannot start", () => Effect.gen(function* () {
    const mem = yield* Effect.promise(() => memorySession({
      handlers: {
        hello: ({ stdout }) => {
          stdout("from-memory\n");
          return 0;
        },
      },
    }));
    const memTool = machineTool((effect, signal) => Effect.runPromise(effect, signal ? { signal } : undefined), bashTool(mem)).bash!;
    const memOut = yield* Effect.promise(() => memTool.execute!({ command: "hello" }, { toolCallId: "call-1", messages: [], context: {} }));
    expect(memOut).toMatchObject({ ok: true, text: "from-memory" });

    const dir = mkdtempSync(join(tmpdir(), "autopr-bash-missing-"));
    try {
      const brokenProvider: Provider = {
        ...hostProvider(),
        exec: async (_id, input) => {
          input.onChunk({ stream: "stderr", text: "sh: 1: cd: can't cd to /missing\n" });
          return { exitCode: 2, timedOut: false };
        },
      };
      const brokenSession = yield* Effect.promise(() => hostSession(dir, brokenProvider));
      const brokenTool = machineTool((effect, signal) => Effect.runPromise(effect, signal ? { signal } : undefined), bashTool(brokenSession)).bash!;
      const brokenOut = yield* Effect.promise(() => brokenTool.execute!({ command: "pwd", cwd: "/missing" }, { toolCallId: "call-1", messages: [], context: {} }));
      expect(brokenOut).toMatchObject({
        ok: false,
        text: "sh: 1: cd: can't cd to /missing\n\nThe command exited with code 2.",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));
});
