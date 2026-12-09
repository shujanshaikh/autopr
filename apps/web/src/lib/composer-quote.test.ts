import { describe, expect, it } from "vite-plus/test";

import { appendQuote, quoteMarkdown } from "./composer-quote";

describe("quoteMarkdown", () => {
  it("quotes every line and keeps one blank quoted line between paragraphs", () => {
    expect(quoteMarkdown("\nFirst line\nsecond line  \n\n\n\nNext paragraph\n")).toBe(
      "> First line\n> second line\n>\n> Next paragraph",
    );
  });

  it("keeps the indentation of selected code", () => {
    expect(quoteMarkdown("  if (x) {\n    run();\n  }")).toBe(">   if (x) {\n>     run();\n>   }");
  });

  it("normalizes Windows line endings", () => {
    expect(quoteMarkdown("a\r\nb")).toBe("> a\n> b");
  });
});

describe("appendQuote", () => {
  it("starts an empty composer with the quote and room to type", () => {
    expect(appendQuote("", "Selected text")).toBe("> Selected text\n\n");
  });

  it("adds the quote after an existing draft", () => {
    expect(appendQuote("Why is this slow?", "Selected text")).toBe("Why is this slow?\n\n> Selected text\n\n");
    expect(appendQuote("Why is this slow?\n", "Selected text")).toBe("Why is this slow?\n\n> Selected text\n\n");
  });
});
