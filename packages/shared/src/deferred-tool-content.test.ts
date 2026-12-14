import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import {
  deferMachineToolContent,
  deferredToolContent,
  machineToolContent,
  MIN_DEFERRED_TOOL_CHARS,
} from "./deferred-tool-content";
import { readMachineToolPart } from "./machine-tool-parts";
import { extractThreadDiffEntries } from "./thread-diff";

type Part = UIMessage["parts"][number];

const source = { threadId: "thread-1", messageId: "message-1", piece: "piece-1" };
const longBody = Array.from({ length: 400 }, (_, index) => `${index + 1}: line ${index + 1}`).join("\n");

const toolPart = (type: string, output: unknown, input: unknown = { command: "pnpm test" }) =>
  ({ type, toolCallId: "call-1", state: "output-available", input, output }) as Part;

describe("deferMachineToolContent", () => {
  it("keeps the status header of a long successful output and leaves out its body", () => {
    const part = toolPart("tool-read_file", { text: `OK 0.1s\noutput:\nsha=abc lines=400 nextOffset=end\n${longBody}\n` }, { path: "src/a.ts" });

    const deferred = deferMachineToolContent(part, source);

    expect(deferred).toMatchObject({
      output: {
        text: "OK 0.1s\noutput:\nsha=abc lines=400 nextOffset=end\n",
        deferredContent: { ...source, toolCallId: "call-1", chars: longBody.length },
      },
    });
    expect(JSON.stringify(deferred).length).toBeLessThan(JSON.stringify(part).length / 10);
    expect(machineToolContent([part], "call-1")).toBe(longBody);
  });

  it("keeps short outputs, failures, and tools it does not know whole", () => {
    const short = toolPart("tool-run", { text: "OK exit=0 1.2s\noutput:\nall tests passed\n" });
    const failed = toolPart("tool-run", { text: `FAILED exit=1 3.0s\noutput:\n${longBody}` });
    const subagent = toolPart("tool-subagent_read", "x".repeat(MIN_DEFERRED_TOOL_CHARS * 2));

    expect(deferMachineToolContent(short, source)).toBe(short);
    expect(deferMachineToolContent(failed, source)).toBe(failed);
    expect(deferMachineToolContent(subagent, source)).toBe(subagent);
  });
});

describe("a deferred output on the client", () => {
  it("still reads as a finished tool with its details and points at where its body lives", () => {
    const part = deferMachineToolContent(toolPart("tool-run", { text: `OK exit=0 4.0s\noutput:\n${longBody}` }), source);

    const read = readMachineToolPart(part);

    expect(read).toMatchObject({ state: "output-available", output: { content: "", details: {} } });
    expect(deferredToolContent("output" in read ? read.output : undefined)).toEqual({
      ...source,
      toolCallId: "call-1",
      chars: longBody.length,
    });
  });

  it("keeps a file edit's diff in the Diffs panel", () => {
    const edit = toolPart(
      "tool-edit_file",
      { text: `OK 0.1s\noutput:\n${longBody}` },
      { path: "src/a.ts", find: "old line\n", replace: "new line\n" },
    );
    const message = { id: "message-1", role: "assistant", parts: [deferMachineToolContent(edit, source)] } as UIMessage;

    expect(extractThreadDiffEntries([message])).toMatchObject([{ file: "src/a.ts" }]);
  });
});
