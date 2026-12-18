// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { ThreadFileMarkdown } from "./thread-file-markdown";

afterEach(cleanup);

it.each([
  ["setup.md", "docs/setup.md"],
  ["../README.md#install", "README.md"],
  ["/LICENSE", "LICENSE"],
])("opens the repository file behind %s", async (href, path) => {
  const onOpenPath = vi.fn();
  render(<ThreadFileMarkdown path="docs/guide.md" content={`Read [this](${href}).`} onOpenPath={onOpenPath} />);
  fireEvent.click(await screen.findByText("this"));
  expect(onOpenPath).toHaveBeenCalledExactlyOnceWith(path);
});

it("leaves web links alone and never renders a script link", async () => {
  const onOpenPath = vi.fn();
  render(
    <ThreadFileMarkdown
      path="docs/guide.md"
      content="[site](https://example.com/a) and [bad](javascript:alert(1))"
      onOpenPath={onOpenPath}
    />,
  );
  expect((await screen.findByText("site")).getAttribute("href")).toBe("https://example.com/a");
  fireEvent.click(screen.getByText("site"));
  expect(onOpenPath).not.toHaveBeenCalled();
  expect(document.querySelector("[href^=javascript]")).toBeNull();
});
