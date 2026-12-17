import { afterEach, expect, it, vi } from "vite-plus/test";

import { reloadForStaleChunk, staleChunkReloadPending } from "./stale-chunk-reload";

afterEach(() => vi.unstubAllGlobals());

it("reloads once for a missing app module and leaves offline and unrelated failures alone", () => {
  const reload = vi.fn();
  const navigator = { onLine: false };
  const sessionStorage = { getItem: vi.fn(), setItem: vi.fn() };
  vi.stubGlobal("window", { location: { reload }, navigator, sessionStorage });

  const missing = new TypeError("Importing a module script failed.");
  reloadForStaleChunk(missing);
  navigator.onLine = true;
  reloadForStaleChunk(new TypeError("Failed to fetch"));
  sessionStorage.getItem.mockReturnValueOnce(String(Date.now()));
  reloadForStaleChunk(missing);
  expect(reload).not.toHaveBeenCalled();
  expect(staleChunkReloadPending()).toBe(false);

  reloadForStaleChunk(missing);
  reloadForStaleChunk(missing);
  expect(reload).toHaveBeenCalledOnce();
  expect(staleChunkReloadPending()).toBe(true);
});
