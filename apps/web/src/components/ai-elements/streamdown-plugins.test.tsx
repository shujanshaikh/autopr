// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { lazy } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { markdownComponents } from "./markdown-components";
import { MessageResponse } from "./message";
import { useStreamdownPlugins } from "./streamdown-plugins";

const charactersRead = vi.hoisted(() => ({ total: 0 }));

vi.mock("shiki/core", async (importOriginal) => {
  const shiki = await importOriginal<typeof import("shiki/core")>();
  return {
    ...shiki,
    createHighlighterCore: async (options: Parameters<typeof shiki.createHighlighterCore>[0]) => {
      const highlighter = await shiki.createHighlighterCore(options);
      const { codeToTokens } = highlighter;
      highlighter.codeToTokens = (code, tokenOptions) => {
        charactersRead.total += code.length;
        return codeToTokens(code, tokenOptions);
      };
      return highlighter;
    },
  };
});

const sqlDownload = vi.hoisted(() => ({ fails: false }));

vi.mock("shiki/langs/sql.mjs", async (importOriginal) => {
  const sql = await importOriginal<typeof import("shiki/langs/sql.mjs")>();
  return {
    get default() {
      if (sqlDownload.fails) throw new TypeError("Failed to fetch dynamically imported module: /assets/sql-old.js");
      return sql.default;
    },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useStreamdownPlugins", () => {
  it("adds only the code highlighter for plain markdown", () => {
    const { result } = renderHook(() => useStreamdownPlugins("Plain **text**"));

    expect(Object.keys(result.current.plugins)).toEqual(["code"]);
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

  it("highlights fenced code and keeps inline code inline", async () => {
    const { container, findByText } = render(<MessageResponse>{"Use `x`\n\n```ts\nconst x = 1;\n```"}</MessageResponse>);

    expect(container.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe("x");
    await findByText("const", { selector: "pre code span" }, { timeout: 10_000 });
  });

  it("has a style for every class that colors highlighted code", async () => {
    const { findByText } = render(<MessageResponse>{"```ts\nconst x = 1;\n```"}</MessageResponse>);
    const keyword = await findByText("const", { selector: "pre code span span" }, { timeout: 10_000 });
    const styles = readFileSync(resolve(import.meta.dirname, "../../styles.css"), "utf8");
    const generated = /@source inline\("(.*)"\)/.exec(styles)?.[1]?.split(" ");

    expect(keyword.style.getPropertyValue("--sdm-c")).not.toBe("");
    expect(generated).toEqual([...keyword.classList]);
  });

  it("keeps streamed code readable when its language fails to download and highlights it once that works", async () => {
    sqlDownload.fails = true;
    const { container, findByText, rerender } = render(<MessageResponse isAnimating>{"```sql\nselect 1"}</MessageResponse>);
    await waitFor(() => expect(container.querySelector("pre")?.textContent?.trim()).toBe("select 1"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.querySelector("pre code span span")?.textContent).toBe("select 1");

    sqlDownload.fails = false;
    rerender(<MessageResponse isAnimating>{"```sql\nselect 1 from users"}</MessageResponse>);

    await findByText("select", { selector: "pre code span span" }, { timeout: 10_000 });
    expect(container.querySelector("pre")?.textContent?.trim()).toBe("select 1 from users");
  });

  it("reads each finished line of streamed code a fixed number of times", async () => {
    const code = Array.from({ length: 60 }, (_, index) => `const value${index} = load(${index});\n`).join("");
    const message = (end: number) => (
      <MessageResponse isAnimating>{`\`\`\`ts\n${code.slice(0, end)}`}</MessageResponse>
    );
    const { container, findByText, rerender } = render(message(30));
    await findByText("value0", { selector: "pre code span span" }, { timeout: 10_000 });
    charactersRead.total = 0;

    for (let end = 30; end <= code.length; end += 30) {
      rerender(message(end));
      await waitFor(() => expect(container.querySelector("pre")?.textContent).toContain(code.slice(0, end).trim().split("\n").at(-1)));
    }
    await findByText("value59", { selector: "pre code span span" });

    expect(charactersRead.total).toBeGreaterThan(code.length);
    expect(charactersRead.total).toBeLessThan(code.length * 10);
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

  it("gives a mermaid fence a diagram block instead of a code block", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
    const { container } = render(
      <MessageResponse>{"```mermaid\nflowchart TD\n  A --> B\n```"}</MessageResponse>
    );

    await waitFor(
      () =>
        expect(
          container.querySelector('[data-streamdown="mermaid-block"]')
        ).not.toBeNull(),
      { timeout: 10_000 }
    );
    expect(container.querySelector('[data-streamdown="code-block"]')).toBeNull();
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
