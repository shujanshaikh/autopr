// @vitest-environment jsdom

import { cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { lazy } from "react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { markdownComponents } from "./markdown-components";
import { MessageResponse } from "./message";
import { useStreamdownPlugins } from "./streamdown-plugins";

afterEach(cleanup);

describe("useStreamdownPlugins", () => {
  it("adds only the code highlighter for plain markdown", () => {
    const { result } = renderHook(() => useStreamdownPlugins("Plain **text**"));

    expect(Object.keys(result.current.plugins)).toEqual(["code"]);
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
  it("keeps the code and surrounding markdown when the lazy renderer fails to download", async () => {
    const error = new TypeError("Failed to fetch dynamically imported module: /assets/highlighted-body-old.js");
    const code = lazy(() => Promise.reject(error));
    const { container } = render(
      <MessageResponse components={{ ...markdownComponents, code }}>
        {"**Answer**\n\n```ts\nconst answer = 42;\n```"}
      </MessageResponse>,
      { onCaughtError: (caught) => expect(caught).toBe(error) }
    );

    await waitFor(() => expect(container.querySelector("pre")?.textContent?.trim()).toBe("const answer = 42;"));
    expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe("Answer");
  });

  it("still renders code fences as blocks and inline code as inline", async () => {
    const { container } = render(<MessageResponse>{"Use `x`\n\n```ts\nconst x = 1;\n```"}</MessageResponse>);

    expect(container.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe("x");
    await waitFor(() => expect(container.querySelector('[data-streamdown="code-block"]')?.textContent).toContain("const x = 1;"));
  });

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
