import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vite-plus/test";

import { Route } from "#/routes/index";

vi.mock("#/components/landing/landing-page", () => ({ LandingPage: () => null }));

const directory = fileURLToPath(new URL(".", import.meta.url));
const css = readFileSync(resolve(directory, "landing.css"), "utf8");
const sources = [...css.matchAll(/src: url\("([^"]+)"\)/g)].map(([, source]) => source ?? "");

it("loads the landing fonts from our own files", () => {
  expect(css).not.toMatch(/@import|https?:|url\("?\/\//);
  expect(sources).toHaveLength(6);
  for (const source of sources) expect(existsSync(resolve(directory, source)), source).toBe(true);
});

it("preloads only font files the stylesheet also uses", async () => {
  const head = await Route.options.head?.({} as never);
  const preloads = (head?.links ?? []).filter((link) => link?.rel === "preload");
  expect(preloads.map((link) => basename(link?.href ?? ""))).toEqual([
    "funnel-display-latin.woff2",
    "funnel-sans-latin.woff2",
  ]);
  for (const link of preloads) {
    expect(link).toMatchObject({ as: "font", crossOrigin: "anonymous" });
    expect(sources.map((source) => basename(source))).toContain(basename(link?.href ?? ""));
  }
});
