import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";

const styles = fileURLToPath(new URL("../../../packages/ui/src/styles/", import.meta.url));
const read = (file: string) => readFileSync(resolve(styles, file), "utf8");
const fonts = read("fonts.css");
const sources = [...fonts.matchAll(/src: url\("([^"]+)"\)/g)].map(([, source]) => source ?? "");

it("loads the app fonts from our own files", () => {
  expect(read("globals.css")).toMatch(/^@import "\.\/fonts\.css";/);
  for (const css of [read("globals.css"), fonts]) expect(css).not.toMatch(/https?:|url\("?\/\//);
  expect(sources).toHaveLength(25);
  expect(new Set(sources).size).toBe(13);
});

it("keeps every font file out of the stylesheet", () => {
  const inlineLimit = 4096;
  for (const source of sources) {
    const { size } = statSync(resolve(styles, source.replace("?no-inline", "")));
    expect(size > inlineLimit || source.endsWith("?no-inline"), source).toBe(true);
  }
});
