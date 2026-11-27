import { ComputerUse, ComputerUseNotReadyError, SandboxError, SandboxStateChangeInProgress, type SandboxDesktop } from "@autopr/agent/sandbox";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeHandle, fakeHttpClient, fakeSandboxes } from "./effect.test-helper";
import type { ProjectSandbox } from "./projectSandbox";
import { SandboxPreviews } from "./sandboxPreviews";

const desktop = {
  computerUse: {},
  refreshActivity: Effect.void,
  previewUrl: (port: number) => Effect.succeed(`http://${port}-sandbox.proxy.test/token/`),
} as unknown as SandboxDesktop;

function setup(options: { ensureReady?: Effect.Effect<void>; provider?: ProjectSandbox["sandboxProvider"] } = {}) {
  const events: string[] = [];
  const ensureReady = vi.fn(() => (options.ensureReady ?? Effect.void).pipe(Effect.andThen(Effect.sync(() => { events.push("ready"); }))));
  const recoverStream = vi.fn(() => Effect.sync(() => { events.push("recovered"); }));
  const sandboxes = fakeSandboxes({
    handle: fakeHandle({ provider: options.provider ?? "e2b", desktop }),
    sdk: { run: async () => ({ exitCode: 0, stdout: "", stderr: "", output: "", timedOut: false }) } as never,
  });
  const layer = SandboxPreviews.layer.pipe(
    Layer.provide(Layer.mergeAll(
      sandboxes.layer,
      Layer.succeed(ComputerUse, ComputerUse.of({ ensureReady, recoverStream, invalidate: () => Effect.void })),
      fakeHttpClient(() => new Response("ok")),
    )),
    Layer.provideMerge(actionContext(fakeActionCtx())),
  );
  const project = { sandboxId: "sandbox-1", sandboxProvider: options.provider ?? "e2b" } as const;
  return { layer, project, events, ensureReady, recoverStream, start: sandboxes.start };
}

describe("desktop previews", () => {
  it.effect("serves an HTTPS preview with the noVNC WebSocket route", () => Effect.gen(function* () {
    const { layer, project } = setup();
    const preview = yield* SandboxPreviews.use((previews) => previews.desktop(project, { recoverStream: false }))
      .pipe(Effect.provide(layer));
    expect(preview).toEqual({
      url: "https://6080-sandbox.proxy.test/token",
      websocketUrl: "wss://6080-sandbox.proxy.test/token/websockify",
      port: 6080,
      expiresInSeconds: 3600,
    });
  }));

  it.effect("shares one open between concurrent callers, and recovers only after it", () => Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const { layer, project, events, ensureReady, start } = setup({ ensureReady: Deferred.await(release) });

    yield* Effect.gen(function* () {
      const previews = yield* SandboxPreviews;
      const first = yield* Effect.forkChild(previews.desktop(project, { recoverStream: false }));
      const second = yield* Effect.forkChild(previews.desktop(project, { recoverStream: false }));
      const recovery = yield* Effect.forkChild(previews.desktop(project, { recoverStream: true }));
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      expect(events).toEqual([]);
      yield* Deferred.succeed(release, undefined);

      const [a, b] = yield* Fiber.joinAll([first, second]);
      expect(a).toBe(b);
      yield* Fiber.join(recovery);
    }).pipe(Effect.provide(layer));

    expect(ensureReady).toHaveBeenCalledOnce();
    expect(events).toEqual(["ready", "recovered"]);
    expect(start).toHaveBeenCalledTimes(2);
  }));

  it.effect("keeps a queued recovery's failure away from opens that joined the earlier open", () => Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const { layer, project, recoverStream, ensureReady } = setup({ ensureReady: Deferred.await(release) });
    recoverStream.mockImplementation(() =>
      Effect.fail(new ComputerUseNotReadyError({ message: "stream stuck" })) as never);

    yield* Effect.gen(function* () {
      const previews = yield* SandboxPreviews;
      const first = yield* Effect.forkChild(previews.desktop(project, { recoverStream: false }));
      const recovery = yield* Effect.forkChild(Effect.flip(previews.desktop(project, { recoverStream: true })));
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      const late = yield* Effect.forkChild(previews.desktop(project, { recoverStream: false }));
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      yield* Deferred.succeed(release, undefined);

      expect(yield* Fiber.join(late)).toBe(yield* Fiber.join(first));
      expect(ensureReady).toHaveBeenCalledOnce();
      expect((yield* Fiber.join(recovery)).message).toBe("stream stuck");
    }).pipe(Effect.provide(layer));
  }));

  it.effect("retries Daytona while its sandbox is still changing state", () => Effect.gen(function* () {
    const { layer, project, start } = setup({ provider: "daytona" });
    const handle = fakeHandle({ desktop });
    start.mockImplementationOnce(() => Effect.fail(new SandboxError({
      provider: "daytona",
      reason: new SandboxStateChangeInProgress({ message: "State change in progress" }),
    })) as never).mockImplementation(() => Effect.succeed(handle));

    const fiber = yield* SandboxPreviews.use((previews) => previews.refreshActivity(project)).pipe(
      Effect.provide(layer),
      Effect.forkChild,
    );
    yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(fiber);
    expect(start).toHaveBeenCalledTimes(2);
  }));

  it.effect("refuses previews on Sandbox SDK providers", () => Effect.gen(function* () {
    const { layer } = setup();
    const error = yield* SandboxPreviews.use((previews) =>
      previews.terminal({ sandboxId: "boat-1", sandboxProvider: "boat" }, "/home/user/repo")).pipe(
      Effect.provide(layer),
      Effect.flip,
    );
    expect(error).toMatchObject({ code: "SANDBOX_FEATURE_UNAVAILABLE", message: "Boat sandboxes do not support terminal previews." });
  }));
});
