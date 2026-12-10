// @vitest-environment jsdom

import { cleanup, render, waitFor } from "@testing-library/react";
import { getAllIcons, getIcon } from "material-file-icons";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as lookup from "virtual:file-icons";
import { FileTypeIcon, iconNameFor } from "./file-type-icon";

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

  it("tries again on the next mount after the lookup or an icon fails to download", async () => {
    let lookupAttempts = 0;
    let svgAttempts = 0;
    vi.resetModules();
    vi.doMock("virtual:file-icons", async (importOriginal) => {
      lookupAttempts += 1;
      if (lookupAttempts === 1) throw new Error("network error");
      const actual = await importOriginal<typeof lookup>();
      return {
        ...actual,
        svgLoaders: new Proxy(actual.svgLoaders, {
          get: (loaders, name: string) => () => {
            svgAttempts += 1;
            return svgAttempts === 1 ? Promise.reject(new Error("network error")) : loaders[name]();
          },
        }),
      };
    });
    const { FileTypeIcon: FreshFileTypeIcon } = await import("./file-type-icon");

    render(<FreshFileTypeIcon file="package.json" />);
    await waitFor(() => expect(lookupAttempts).toBe(1));
    cleanup();

    render(<FreshFileTypeIcon file="package.json" />);
    await waitFor(() => expect(svgAttempts).toBe(1));
    cleanup();

    const { container } = render(<FreshFileTypeIcon file="package.json" />);
    await waitFor(() => expect(container.querySelector("span")?.dataset.fileIcon).toBe(getIcon("package.json").name));
    vi.doUnmock("virtual:file-icons");
  });
});
