import { describe, expect, it } from "vite-plus/test";

import {
  firstUserMessageForTitle,
  MAX_THREAD_TITLE_MESSAGE_LENGTH,
  threadTitleRetryDelayMs,
} from "./thread-title";

describe("thread title", () => {
  it("uses the first user message with text", () => {
    expect(firstUserMessageForTitle([
      { role: "assistant", parts: [{ type: "text", text: "skip" }] },
      { role: "user", parts: [{ type: "text", text: "  " }] },
      { role: "user", parts: [{ type: "text", text: "  Fix the login flow  " }, { type: "text", text: "now" }] },
      { role: "user", parts: [{ type: "text", text: "later" }] },
    ])).toBe("Fix the login flow\nnow");
  });

  it("describes an image-only first message", () => {
    expect(firstUserMessageForTitle([
      { role: "user", parts: [{ type: "file", url: "https://example.test/image.png" }] },
    ])).toBe("Review the attached image");
  });

  it("keeps long prompts within what the title route accepts", () => {
    expect(firstUserMessageForTitle([
      { role: "user", parts: [{ type: "text", text: "x".repeat(MAX_THREAD_TITLE_MESSAGE_LENGTH + 1) }] },
    ])).toHaveLength(MAX_THREAD_TITLE_MESSAGE_LENGTH);
  });

  it("backs retries off up to a ceiling", () => {
    expect([0, 1, 2, 10].map(threadTitleRetryDelayMs)).toEqual([750, 1_500, 3_000, 8_000]);
  });
});
