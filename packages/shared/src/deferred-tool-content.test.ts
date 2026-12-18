import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import {
  deferMachineToolContent,
  deferMachineToolOutput,
  deferredToolContent,
  DeferredToolContentPendingError,
  deferredToolRetry,
  deferredToolRetryDelay,
  loadToolContentArgs,
  machineToolContent,
} from "./deferred-tool-content";
import { readMachineToolPart } from "./machine-tool-parts";
import { extractThreadDiffEntries } from "./thread-diff";

type Part = UIMessage["parts"][number];

const source = { threadId: "thread-1", messageId: "message-1", piece: "piece-1" };
const liveSource = { threadId: "thread-1", messageId: "message-1" };
const longBody = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n");

const toolPart = (type: string, output: unknown, input: unknown = { command: "pnpm test" }) =>
  ({ type, toolCallId: "call-1", state: "output-available", input, output }) as Part;

describe("deferMachineToolContent", () => {
  it("leaves out the body of a long successful output and points at where it lives", () => {
    const part = toolPart("tool-read", { ok: true, text: longBody }, { path: "src/a.ts" });

    const deferred = deferMachineToolContent(part, source);

    expect(deferred).toMatchObject({
      output: {
        ok: true,
        text: "",
        deferredContent: { ...source, toolCallId: "call-1" },
      },
    });
    expect(machineToolContent([part], "call-1")).toBe(longBody);
  });

  it("omits piece when deferring on a live stream without a persisted piece hash", () => {
    const output = deferMachineToolOutput("bash", "call-1", { ok: true, text: longBody }, liveSource);

    expect(output).toEqual({
      ok: true,
      text: "Full output will be available in the saved reply.",
      deferredContent: { threadId: "thread-1", messageId: "message-1", toolCallId: "call-1" },
    });
    expect(deferredToolContent(output)).toEqual({
      threadId: "thread-1",
      messageId: "message-1",
      toolCallId: "call-1",
    });
    expect(loadToolContentArgs(deferredToolContent(output)!)).toEqual({
      threadId: "thread-1",
      messageId: "message-1",
      toolCallId: "call-1",
    });
    expect(loadToolContentArgs({ ...source, toolCallId: "call-1" })).toEqual({
      ...source,
      toolCallId: "call-1",
    });
  });

  it("keeps short outputs, failures, and tools it does not know whole", () => {
    const short = toolPart("tool-bash", { ok: true, text: "all tests passed" });
    const failed = toolPart("tool-bash", { ok: false, text: longBody });
    const subagent = toolPart("tool-subagent_read", longBody);

    expect(deferMachineToolContent(short, source)).toBe(short);
    expect(deferMachineToolContent(failed, source)).toBe(failed);
    expect(deferMachineToolContent(subagent, source)).toBe(subagent);
  });
});

describe("deferred tool retry policy", () => {
  it("polls pending live outputs across progress saves and fails fast on other errors", () => {
    const pending = new DeferredToolContentPendingError();
    const failed = new Error("unavailable");

    expect(deferredToolRetry(11, pending, true)).toBe(true);
    expect(deferredToolRetry(12, pending, true)).toBe(false);
    expect(deferredToolRetry(3, pending, false)).toBe(true);
    expect(deferredToolRetry(4, pending, false)).toBe(false);
    expect(deferredToolRetry(0, failed, true)).toBe(true);
    expect(deferredToolRetry(1, failed, true)).toBe(false);
    expect(deferredToolRetryDelay(0, pending)).toBe(1_500);
    expect(deferredToolRetryDelay(3, pending)).toBe(3_000);
    expect(deferredToolRetryDelay(11, pending)).toBe(12_000);
    expect(deferredToolRetryDelay(0, failed)).toBe(1_000);
  });
});

describe("a deferred output on the client", () => {
  it("still reads as a finished tool with its details and points at where its body lives", () => {
    const part = deferMachineToolContent(toolPart("tool-bash", { ok: true, text: longBody }), source);

    const read = readMachineToolPart(part);

    expect(read).toMatchObject({ state: "output-available", output: { content: "", details: {} } });
    expect(deferredToolContent("output" in read ? read.output : undefined)).toEqual({ ...source, toolCallId: "call-1" });
  });

  it("reads a live-deferred output without a piece hash", () => {
    const part = deferMachineToolContent(toolPart("tool-bash", { ok: true, text: longBody }), liveSource);

    const read = readMachineToolPart(part);

    expect(read).toMatchObject({ state: "output-available", output: { content: "Full output will be available in the saved reply.", details: {} } });
    expect(deferredToolContent("output" in read ? read.output : undefined)).toEqual({
      threadId: "thread-1",
      messageId: "message-1",
      toolCallId: "call-1",
    });
  });

  it("keeps a file edit's diff in the Diffs panel", () => {
    const edit = toolPart(
      "tool-edit",
      { ok: true, text: longBody },
      { path: "src/a.ts", edits: [{ oldText: "old line\n", newText: "new line\n" }] },
    );
    const message = { id: "message-1", role: "assistant", parts: [deferMachineToolContent(edit, liveSource)] } as UIMessage;

    expect(extractThreadDiffEntries([message])).toMatchObject([{ file: "src/a.ts" }]);
  });
});
