// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { PierreDiffWorkerPool } from "./pierre-diff-renderer";
import { PierreDiffWorkerPoolProvider } from "./pierre-diff-view";

const workerPool = vi.hoisted(() => ({
  getOrCreateWorkerPoolSingleton: vi.fn(() => ({ setRenderOptions: async () => {} })),
  terminateWorkerPoolSingleton: vi.fn(),
}));

vi.mock("@pierre/diffs/worker", () => workerPool);

describe("PierreDiffWorkerPoolProvider", () => {
  it("terminates a pool created outside the inline diff view on unmount", () => {
    const view = render(
      <PierreDiffWorkerPoolProvider>
        <PierreDiffWorkerPool>{null}</PierreDiffWorkerPool>
      </PierreDiffWorkerPoolProvider>,
    );
    expect(workerPool.getOrCreateWorkerPoolSingleton).toHaveBeenCalledTimes(1);

    view.unmount();

    expect(workerPool.terminateWorkerPoolSingleton).toHaveBeenCalledTimes(1);
  });
});
