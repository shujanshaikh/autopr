import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { deferMachineToolContent, deferredToolContent, machineToolContent } from "./deferred-tool-content";
import { readMachineToolPart } from "./machine-tool-parts";
import { extractThreadDiffEntries } from "./thread-diff";

type Part = UIMessage["parts"][number];

const source = { threadId: "thread-1", messageId: "message-1", piece: "piece-1" };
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

  it("keeps short outputs, failures, and tools it does not know whole", () => {
    const short = toolPart("tool-bash", { ok: true, text: "all tests passed" });
    const failed = toolPart("tool-bash", { ok: false, text: longBody });
    const subagent = toolPart("tool-subagent_read", longBody);

    expect(deferMachineToolContent(short, source)).toBe(short);
    expect(deferMachineToolContent(failed, source)).toBe(failed);
    expect(deferMachineToolContent(subagent, source)).toBe(subagent);
  });
});

describe("a deferred output on the client", () => {
  it("still reads as a finished tool with its details and points at where its body lives", () => {
    const part = deferMachineToolContent(toolPart("tool-bash", { ok: true, text: longBody }), source);

    const read = readMachineToolPart(part);

    expect(read).toMatchObject({ state: "output-available", output: { content: "", details: {} } });
    expect(deferredToolContent("output" in read ? read.output : undefined)).toEqual({ ...source, toolCallId: "call-1" });
  });

  it("keeps a file edit's diff in the Diffs panel", () => {
    const edit = toolPart(
      "tool-edit",
      { ok: true, text: longBody },
      { path: "src/a.ts", edits: [{ oldText: "old line\n", newText: "new line\n" }] },
    );
    const message = { id: "message-1", role: "assistant", parts: [deferMachineToolContent(edit, source)] } as UIMessage;

    expect(extractThreadDiffEntries([message])).toMatchObject([{ file: "src/a.ts" }]);
  });
});
