import type { UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";

import { messageParts } from "./messages";

describe("messageParts", () => {
  it("keeps live-deferred machine tool outputs out of raw JSON details and attaches deferredContent", () => {
    const parts = messageParts([
      {
        type: "tool-bash",
        toolCallId: "call-1",
        state: "output-available",
        input: { command: "pnpm test" },
        output: {
          ok: true,
          text: "",
          deferredContent: { threadId: "thread-1", messageId: "message-1", toolCallId: "call-1" },
        },
      } as UIMessage["parts"][number],
    ]);

    expect(parts).toHaveLength(1);
    const [part] = parts;
    expect(part?.kind).toBe("tool");
    if (part?.kind === "tool") {
      expect(part.deferredContent).toEqual({ threadId: "thread-1", messageId: "message-1", toolCallId: "call-1" });
      expect(part.details).toContain("### Input");
      expect(part.details).not.toContain("deferredContent");
      expect(part.details).not.toContain("### Output");
    }
  });

  it("keeps short machine tool outputs inline", () => {
    const parts = messageParts([
      {
        type: "tool-bash",
        toolCallId: "call-2",
        state: "output-available",
        input: { command: "pnpm test" },
        output: { ok: true, text: "3 passed" },
      } as UIMessage["parts"][number],
    ]);

    const [part] = parts;
    expect(part?.kind).toBe("tool");
    if (part?.kind === "tool") {
      expect(part.deferredContent).toBeUndefined();
      expect(part.details).toContain("### Output\n\n3 passed");
    }
  });
});
