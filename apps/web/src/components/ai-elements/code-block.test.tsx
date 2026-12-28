// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { BundledLanguage } from "shiki";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { CodeBlock } from "./code-block";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function tokenSpans(container: HTMLElement): HTMLSpanElement[] {
  return Array.from(container.querySelectorAll("pre code span span"));
}

describe("CodeBlock", () => {
  it("highlights json with Shiki light and dark token styles", async () => {
    const code = '{\n  "name": "autopr",\n  "count": 42,\n  "ok": true\n}';
    const { container } = render(<CodeBlock code={code} language="json" />);

    await waitFor(
      () => {
        const spans = tokenSpans(container);
        expect(
          spans.some(
            (span) =>
              span.textContent === "42" &&
              span.style.getPropertyValue("--shiki-dark") !== ""
          )
        ).toBe(true);
      },
      { timeout: 10_000 }
    );

    const pre = container.querySelector("pre");
    expect(pre?.style.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(pre?.style.getPropertyValue("--shiki-dark-bg")).toBe("#24292e");

    const numberSpan = tokenSpans(container).find(
      (span) => span.textContent === "42"
    );
    expect(numberSpan?.style.color).toBe("rgb(0, 92, 197)");
    expect(numberSpan?.style.getPropertyValue("--shiki-dark")).toBe("#79B8FF");

    const second = render(<CodeBlock code='{"cached": 7}' language="json" />);
    const syncNumberSpan = tokenSpans(second.container).find(
      (span) => span.textContent === "7"
    );
    expect(syncNumberSpan?.style.color).toBe("rgb(0, 92, 197)");
  });

  it("highlights typescript and supports diff palette without shiki background", async () => {
    const code = 'export const answer: number = 42;\nconst label = "ok";';
    const { container } = render(
      <CodeBlock
        code={code}
        colorPalette="diff"
        language="typescript"
        useShikiBackground={false}
      />
    );

    await waitFor(
      () => {
        const spans = tokenSpans(container);
        expect(
          spans.some(
            (span) =>
              span.textContent === "export" &&
              span.style.getPropertyValue("--shiki-dark").includes("--diffs-deleted-dark")
          )
        ).toBe(true);
      },
      { timeout: 10_000 }
    );

    const pre = container.querySelector("pre");
    expect(pre?.style.backgroundColor).toBe("");
    expect(pre?.style.getPropertyValue("--shiki-dark-bg")).toBe("");
  });

  it("highlights bash via shellscript alias and reuses loaded grammar for sh", async () => {
    const { container } = render(
      <CodeBlock code='echo "hello world" && ls -la' language="bash" />
    );

    await waitFor(
      () => {
        const spans = tokenSpans(container);
        expect(
          spans.some(
            (span) =>
              span.textContent === '"hello world"' &&
              span.style.getPropertyValue("--shiki-dark") === "#9ECBFF"
          )
        ).toBe(true);
      },
      { timeout: 10_000 }
    );

    const shRender = render(<CodeBlock code='echo "cached"' language="sh" />);
    expect(
      tokenSpans(shRender.container).some(
        (span) =>
          span.textContent === '"cached"' &&
          span.style.getPropertyValue("--shiki-dark") === "#9ECBFF"
      )
    ).toBe(true);
  });

  it("shows its own text when another block differs only in the middle", async () => {
    const block = (middle: string) =>
      `const start = "${"a".repeat(100)}";\nconst middle = "${middle}";\nconst end = "${"z".repeat(100)}";`;
    const first = render(<CodeBlock code={block("one")} language="typescript" />);
    await waitFor(() => expect(tokenSpans(first.container).length).toBeGreaterThan(3), { timeout: 10_000 });

    const second = render(<CodeBlock code={block("two")} language="typescript" />);

    expect(second.container.textContent).toContain('const middle = "two"');
  });

  it("renders plain text synchronously with GitHub theme colors", () => {
    const { container } = render(
      <CodeBlock code={"line 1\n\nline 3"} language={"text" as BundledLanguage} />
    );

    const pre = container.querySelector("pre");
    expect(pre?.style.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(pre?.style.getPropertyValue("--shiki-dark-bg")).toBe("#24292e");
    expect(pre?.style.getPropertyValue("--shiki-dark")).toBe("#e1e4e8");
    expect(container.textContent).toBe("line 1\nline 3");
  });

  it("falls back cleanly to plain text for unknown languages without logging errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(
      <CodeBlock
        code="unrecognized language body"
        language={"not-a-real-language" as BundledLanguage}
      />
    );

    await waitFor(
      () => {
        const pre = container.querySelector("pre");
        expect(pre?.style.getPropertyValue("--shiki-dark-bg")).toBe("#24292e");
      },
      { timeout: 10_000 }
    );

    expect(container.textContent).toBe("unrecognized language body");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("loads non-common bundled languages lazily via shiki/langs", async () => {
    const { container } = render(
      <CodeBlock code="query { viewer { login } }" language="graphql" />
    );

    await waitFor(
      () => {
        const spans = tokenSpans(container);
        expect(
          spans.some(
            (span) =>
              span.textContent === "query" &&
              span.style.getPropertyValue("--shiki-dark") !== ""
          )
        ).toBe(true);
      },
      { timeout: 10_000 }
    );
  });

  it("uses Shiki JS regex engine and never references Oniguruma or WASM", async () => {
    const codeBlockSource = readFileSync(
      resolve(import.meta.dirname, "code-block.tsx"),
      "utf8"
    );
    const highlighterSource = readFileSync(
      resolve(import.meta.dirname, "code-block-highlighter.ts"),
      "utf8"
    );

    for (const source of [codeBlockSource, highlighterSource]) {
      expect(source).not.toMatch(/from\s+["']shiki(?:\/bundle\/(?:full|web)|\/engine\/oniguruma|\/wasm)["']/);
      expect(source).not.toContain("engine-oniguruma");
      expect(source).not.toContain("createOnigurumaEngine");
      expect(source).not.toContain("shiki/wasm");
    }

    vi.resetModules();
    const actualJsEngine = await import("shiki/engine/javascript");
    const createJsEngineSpy = vi.fn(actualJsEngine.createJavaScriptRegexEngine);

    vi.doMock("shiki/engine/javascript", () => ({
      createJavaScriptRegexEngine: createJsEngineSpy,
    }));
    vi.doMock("shiki/engine/oniguruma", () => {
      throw new Error("Oniguruma engine must not be loaded by CodeBlock");
    });
    vi.doMock("shiki/wasm", () => {
      throw new Error("Shiki WASM must not be loaded by CodeBlock");
    });

    try {
      const { CodeBlock: IsolatedCodeBlock } = await import("./code-block");
      const { container } = render(
        <IsolatedCodeBlock code='{"engine": "js"}' language="json" />
      );

      await waitFor(
        () => {
          expect(createJsEngineSpy).toHaveBeenCalledWith({ forgiving: true });
          expect(
            tokenSpans(container).some(
              (span) =>
                span.textContent === '"js"' &&
                span.style.getPropertyValue("--shiki-dark") === "#9ECBFF"
            )
          ).toBe(true);
        },
        { timeout: 10_000 }
      );
    } finally {
      vi.doUnmock("shiki/engine/javascript");
      vi.doUnmock("shiki/engine/oniguruma");
      vi.doUnmock("shiki/wasm");
      vi.resetModules();
    }
  });

  it("keeps raw code visible and recovers after a highlighter load failure", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.resetModules();

    const actualHighlighter = await import("./code-block-highlighter");
    let shouldFail = true;

    vi.doMock("./code-block-highlighter", () => ({
      tokenizeCodeSync: (code: string, language: string) =>
        shouldFail ? null : actualHighlighter.tokenizeCodeSync(code, language),
      tokenizeCode: async (code: string, language: string) => {
        if (shouldFail) {
          throw new Error("chunk load failed");
        }
        return actualHighlighter.tokenizeCode(code, language);
      },
    }));

    try {
      const { CodeBlock: FailingCodeBlock } = await import("./code-block");
      const first = render(
        <FailingCodeBlock code='{"retry": 1}' language="json" />
      );

      await waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith(
          "Failed to highlight code:",
          expect.any(Error)
        );
      });
      expect(first.container.textContent).toBe('{"retry": 1}');

      shouldFail = false;
      const second = render(
        <FailingCodeBlock code='{"retry": 2}' language="json" />
      );

      await waitFor(
        () => {
          expect(
            tokenSpans(second.container).some(
              (span) =>
                span.textContent === "2" &&
                span.style.getPropertyValue("--shiki-dark") !== ""
            )
          ).toBe(true);
        },
        { timeout: 10_000 }
      );
    } finally {
      vi.doUnmock("./code-block-highlighter");
      vi.resetModules();
    }
  });
});
