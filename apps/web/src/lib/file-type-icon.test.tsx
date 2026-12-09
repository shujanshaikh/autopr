// @vitest-environment jsdom

import { cleanup, render, waitFor } from "@testing-library/react";
import { getIcon } from "material-file-icons";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { FileTypeIcon } from "./file-type-icon";

afterEach(cleanup);

describe("FileTypeIcon", () => {
  it("renders an empty slot on the server so hydration matches", () => {
    const html = renderToString(<FileTypeIcon file="src/app.tsx" className="size-3.5" />);
    expect(html).toBe('<span aria-hidden="true" class="size-3.5"></span>');
  });

  it("fills in the same icon material-file-icons picks for the file name", async () => {
    const { container } = render(<FileTypeIcon file="apps/web/package.json" className="size-3.5" />);
    const span = container.querySelector("span");
    await waitFor(() => expect(span?.dataset.fileIcon).toBe(getIcon("package.json").name));
    const expected = document.createElement("span");
    expected.innerHTML = getIcon("package.json").svg;
    expect(span?.innerHTML).toBe(expected.innerHTML);
    expect(span?.className).toBe("size-3.5");
  });
});
