import { describe, expect, it } from "vite-plus/test";

import { MERMAID_FENCE } from "./mermaid-theme";

describe("MERMAID_FENCE", () => {
  it.each([
    "```mermaid\nflowchart TD",
    "~~~mermaid\nflowchart TD",
    "``` mermaid\nflowchart TD",
    "> ```mermaid\nflowchart TD",
    "- ```mermaid\n  flowchart TD",
    "Intro\n\n```Mermaid title=a\nflowchart TD",
  ])("finds the mermaid fence in %j", (markdown) => {
    expect(MERMAID_FENCE.test(markdown)).toBe(true);
  });

  it("ignores other languages that start with mermaid", () => {
    expect(MERMAID_FENCE.test("```mermaidish\ncode")).toBe(false);
  });
});
