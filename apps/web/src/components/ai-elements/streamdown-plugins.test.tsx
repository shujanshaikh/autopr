// @vitest-environment jsdom

import { cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { MessageResponse } from "./message";
import { useStreamdownPlugins } from "./streamdown-plugins";

afterEach(cleanup);

describe("useStreamdownPlugins", () => {
  it("adds only the code highlighter for plain markdown", () => {
    const { result } = renderHook(() => useStreamdownPlugins("Plain **text**"));

    expect(Object.keys(result.current.plugins)).toEqual(["code"]);
  });

  it("adds mermaid only where diagrams are allowed", () => {
    const { result } = renderHook(() =>
      useStreamdownPlugins("text", { diagrams: true })
    );

    expect(result.current.plugins.mermaid?.language).toBe("mermaid");
  });

  it("loads the CJK plugin once the text has CJK characters", async () => {
    const { result } = renderHook(() => useStreamdownPlugins("**中文**です"));

    await waitFor(() => expect(result.current.plugins.cjk?.name).toBe("cjk"), {
      timeout: 10_000,
    });
  });

  it("highlights code after the highlighter loads", async () => {
    const { result } = renderHook(() => useStreamdownPlugins("text"));
    const code = result.current.plugins.code;
    if (!code) {
      throw new Error("code plugin missing");
    }

    const tokens = await new Promise<unknown>((resolve) => {
      const immediate = code.highlight(
        {
          code: "const answer = 42;",
          language: "ts",
          themes: code.getThemes(),
        },
        resolve
      );
      if (immediate) {
        resolve(immediate);
      }
    });

    expect(tokens).toMatchObject({ tokens: expect.any(Array) });
  });
});

describe("MessageResponse", () => {
  it("renders display math with KaTeX in a finished message", async () => {
    const { container } = render(
      <MessageResponse>{"Energy:\n\n$$E = mc^2$$"}</MessageResponse>
    );

    await waitFor(
      () => expect(container.querySelector(".katex")).not.toBeNull(),
      { timeout: 10_000 }
    );
  });

  it("renders CJK emphasis the same as with an eager plugin", async () => {
    const { container } = render(
      <MessageResponse>{"これは**「強調」**です"}</MessageResponse>
    );

    await waitFor(
      () =>
        expect(
          container.querySelector('[data-streamdown="strong"]')?.textContent
        ).toBe("「強調」"),
      { timeout: 10_000 }
    );
  });
});
