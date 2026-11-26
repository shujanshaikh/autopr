import { describe, expect, it } from "vite-plus/test";

import { truncateToolOutput } from "./format";

describe("tool output formatting", () => {
  it("keeps the error tail for oversized command output", () => {
    const result = truncateToolOutput(
      `${Array.from({ length: 20 }, (_, index) => `progress ${index}`).join("\n")}\nFAIL: useful diagnostic`,
      { direction: "tail", maxLines: 4, maxBytes: 10_000 },
    );

    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("lines");
    expect(result.text).toContain("showing tail");
    expect(result.text).toContain("FAIL: useful diagnostic");
    expect(result.text).not.toContain("progress 0\n");
  });

  it("truncates multibyte text only at valid UTF-8 boundaries", () => {
    const result = truncateToolOutput("prefix\n🙂🙂🙂🙂🙂", {
      direction: "tail",
      maxBytes: 9,
      maxLines: 10,
    });

    expect(result.text).not.toContain("�");
    expect(result.text).toContain("🙂🙂");
  });
});
