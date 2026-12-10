import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DeviceLost, DockLink, type DockRelay, DockRelayError, pollNext, Sandboxes } from "@autopr/agent/sandbox";
import { type DockError, dockSandboxId } from "@autopr/shared/dock";
import { ConfigProvider, Effect, Fiber, Layer, Option } from "effect";

import { type CallRelay, handleCall, type OutputChunk } from "./calls";
import { Git } from "./git";
import { DockPaths, fromNative } from "./paths";
import { PlatformLayer } from "./platform";
import { Processes } from "./processes";

export const SANDBOX_ID = dockSandboxId("device-1", "thread-1");

interface StoredCall {
  readonly op: string;
  readonly input: ArrayBuffer[];
  readonly chunks: OutputChunk[];
  status: "open" | "running" | "done";
  result?: string;
  error?: DockError;
  fiber?: Fiber.Fiber<unknown, unknown>;
}

export const tempFolder = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "autopr-dock-"))),
  (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
);

export const dockLayer = (root: string) => Git.layer.pipe(
  Layer.provideMerge(Processes.layer),
  Layer.provideMerge(PlatformLayer),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ AUTOPR_DOCK_DIR: root }))),
);

export const connectedDevice = Effect.fnUntraced(function* (folders: readonly string[] = []) {
  const { worktrees } = yield* DockPaths;
  const context = yield* Effect.context<DockPaths | Git | Processes | Layer.Success<typeof PlatformLayer>>();
  const home = `${fromNative(worktrees)}/thread-1`;
  const calls = new Map<string, StoredCall>();
  const device = { online: true, loseReply: false };

  const dockSide: CallRelay = {
    claim: (callId) => Effect.sync(() => {
      const call = calls.get(callId)!;
      call.status = "running";
      return { op: call.op, input: call.input };
    }),
    emit: (callId, chunks) => Effect.sync(() => calls.get(callId)!.chunks.push(...chunks)),
    finish: (callId, { chunks, ...outcome }) => Effect.sync(() => {
      const call = calls.get(callId)!;
      call.chunks.push(...chunks);
      Object.assign(call, outcome, { status: "done" });
    }),
  };
  const relay: DockRelay = {
    connection: () => Effect.sync(() => ({ name: "Build box", online: device.online, home })),
    send: ({ callId, op, input }) => Effect.suspend(() => {
      if (!device.online) return Effect.fail(new DockRelayError({ code: "DEVICE_OFFLINE", message: "Offline." }));
      if (calls.has(callId)) return Effect.void;
      const call: StoredCall = { op, input, chunks: [], status: "open" };
      calls.set(callId, call);
      call.fiber = Effect.runForkWith(context)(handleCall(dockSide, callId, folders));
      return device.loseReply ? Effect.fail(new DockRelayError({ message: "Connection reset." })) : Effect.void;
    }),
    next: pollNext(({ callId, after }) => Effect.sync(() => {
      const { status, result, error, chunks } = calls.get(callId)!;
      return { status, result, error, online: device.online, more: false, chunks: chunks.filter((chunk) => chunk.seq > after) };
    })),
    cancel: ({ callId }) => Effect.suspend(() => {
      const fiber = calls.get(callId)?.fiber;
      return fiber ? Fiber.interrupt(fiber) : Effect.void;
    }),
  };

  const onDevice = <A, E>(effect: Effect.Effect<A, E, Sandboxes>, onLost: Option.Option<Effect.Effect<void>> = Option.none()) => effect.pipe(
    Effect.provide(Sandboxes.layer),
    Effect.provideService(DockLink, Option.some(relay)),
    Effect.provideService(DeviceLost, onLost),
  );
  return { device, calls, home, onDevice };
});
