// @vitest-environment jsdom

import { cleanup, render, waitFor } from "@testing-library/react";
import { getAllIcons, getIcon } from "material-file-icons";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as lookup from "./file-icons/lookup.gen";
import { FileTypeIcon, iconNameFor } from "./file-type-icon";

afterEach(cleanup);

const shippedSvgs = import.meta.glob<string>("./file-icons/svg/*.svg", { query: "?raw", import: "default", eager: true });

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

  it("ships every material-file-icons SVG unchanged", () => {
    const icons = getAllIcons();
    expect(Object.keys(shippedSvgs)).toHaveLength(icons.length);
    for (const icon of icons) expect(shippedSvgs[`./file-icons/svg/${icon.name}.svg`], icon.name).toBe(icon.svg);
  });

  it("picks the same icon as material-file-icons for every name it knows", () => {
    const names = [
      "README",
      "Makefile",
      ".gitignore",
      "archive.tar.gz",
      "types.d.ts",
      "button.spec.tsx",
      "trailing.",
      "constructor",
      "object.toString",
      "x.__proto__",
    ];
    for (const icon of getAllIcons()) {
      for (const file of icon.files ?? []) names.push(file, file.toUpperCase(), `prefix-${file}`);
      for (const extension of icon.extensions ?? []) {
        names.push(`file.${extension}`, `FILE.${extension.toUpperCase()}`, `a.b.${extension}`, extension);
      }
    }
    for (const name of names) expect(iconNameFor(name, lookup), name).toBe(getIcon(name).name);
  });
});
