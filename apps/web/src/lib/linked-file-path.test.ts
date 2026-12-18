import { expect, it } from "vite-plus/test";

import { linkedFilePath } from "./linked-file-path";

it.each([
  ["docs/guide.md", "./setup.md", "docs/setup.md"],
  ["docs/guide.md", "../README.md#install", "README.md"],
  ["docs/guide.md", "/LICENSE", "LICENSE"],
  ["docs/guide.md", "#usage", "docs/guide.md"],
  ["notes/a b#1.md", "c%20d.md", "notes/c d.md"],
  ["docs/guide.md", "https://example.com/a.md", undefined],
  ["docs/guide.md", "mailto:a@example.com", undefined],
])("from %s, %s opens %s", (from, href, path) => {
  expect(linkedFilePath(from, href)).toBe(path);
});
