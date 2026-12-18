// @vitest-environment jsdom

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { CanvasBackground } from "./canvas-background";

const wallpaper = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("#/lib/wallpaper", () => ({ useWallpaper: () => ({ missing: false, effect: "none", ...wallpaper.current }) }));

const dots = (view: ReturnType<typeof render>) => view.container.querySelector(".new-thread-dots");

afterEach(cleanup);

it("shows the dots until a wallpaper is chosen", () => {
  wallpaper.current = {};
  expect(dots(render(<CanvasBackground />))).not.toBeNull();
});

it("shows the chosen wallpaper with its effect", () => {
  wallpaper.current = { key: "hills", url: "https://r2.test/hills", effect: "dither" };
  const view = render(<CanvasBackground />);
  expect(dots(view)).toBeNull();
  expect(view.container.querySelector("img")?.src).toBe("https://r2.test/hills");
  expect(view.container.querySelector("[data-effect=dither]")).not.toBeNull();
});

it("falls back to the dots when the image cannot be loaded or is gone", () => {
  wallpaper.current = { key: "hills", url: "https://r2.test/hills" };
  const view = render(<CanvasBackground />);
  fireEvent.error(view.container.querySelector("img")!);
  expect(dots(view)).not.toBeNull();

  wallpaper.current = { key: "hills", missing: true };
  expect(dots(render(<CanvasBackground />))).not.toBeNull();
});
