import {
  connectSandbox,
  createSandbox as createSdkSandbox,
  type Capability,
  type Sandbox,
} from "@opencoredev/sandbox-sdk";
import type { Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { boat } from "@opencoredev/sandbox-sdk/boat";
import { freestyle } from "@opencoredev/sandbox-sdk/freestyle";
import { instabox } from "@opencoredev/sandbox-sdk/instabox";
import {
  isNativeSandboxProvider,
  sandboxProviderLabel,
  type SdkSandboxProvider,
} from "@autopr/config/sandbox-providers";
import { Clock, Context, Effect, Layer, Option, Schedule, Schema } from "effect";

import {
  SandboxError,
  SandboxRefused,
  SandboxRuntimeNotStartedError,
  SandboxTimeout,
} from "./errors";
import type { SandboxDriver, SandboxHandle, SandboxStatus, SandboxTarget } from "./handle";
import { SANDBOX_IDLE_MINUTES, type SandboxProvider } from "./repo-path";
import { LenientOptional } from "../internal/schema";
import { cacheDirectoryStats, sdkCall } from "./sdk-attach";
import { bashCommand, COMMAND_TIMEOUT_EXIT_CODE } from "./shell";

const LIFECYCLE_TIMEOUT_MS = 3 * 60_000;
const INSTABOX_MIN_IDLE_MINUTES = 5;
const LIFECYCLE_POLL_MS = 2_000;

const BOAT_RUNNING = new Set(["ready", "idle", "running"]);
const BOAT_STARTING = new Set(["init", "provisioning", "provisioned", "cloning"]);

const BoatSandbox = Schema.Struct({
  state: LenientOptional(Schema.String),
  stop: LenientOptional(Schema.Struct({ status: LenientOptional(Schema.String) })),
});
type BoatSandbox = typeof BoatSandbox.Type;
const decodeBoatResponse = Schema.decodeUnknownOption(Schema.Struct({ sandbox: Schema.optional(BoatSandbox) }));
const FreestyleVm = Schema.Struct({ state: Schema.optional(Schema.String) });
const decodeFreestyleVm = Schema.decodeUnknownOption(FreestyleVm);

interface NativeRequests {
  request(method: "GET" | "POST", path: string): Promise<unknown>;
}

export class SdkProviders extends Context.Service<SdkProviders, {
  make(provider: SdkSandboxProvider): Provider;
  freestyleVmState(vmId: string): Effect.Effect<unknown, SandboxError>;
}>()("@autopr/agent/sandbox/SdkProviders") {
  static readonly layer = Layer.succeed(SdkProviders, SdkProviders.of({
    make: (provider) => {
      if (provider === "boat") return boat({ snapshots: true });
      return provider === "freestyle" ? freestyle() : instabox();
    },
    freestyleVmState: (vmId) =>
      sdkCall("freestyle", vmId, () => freestyle().api.request<unknown>("GET", "/v5/vms/{vmId}", { params: { vmId } })),
  }));
}

function withKnownInfo(base: Provider, info: SandboxInfo): Provider {
  let known: SandboxInfo | undefined = info;
  return {
    ...base,
    connect: async (id) => {
      const first = known;
      known = undefined;
      return first ?? base.connect(id);
    },
  };
}

function bashProvider(base: Provider): Provider {
  const provider: Provider = { ...base, commandShell: "bash" };
  const exec = base.exec.bind(base);
  provider.exec = (id, input) => exec(id, { ...input, command: bashCommand(input.command) });
  return cacheDirectoryStats(provider);
}

const waitForBoat = Effect.fnUntraced(function* (
  box: Sandbox<unknown, Capability>,
  action: "stop" | "resume",
  done: (sandbox: BoatSandbox) => boolean,
) {
  const deadline = (yield* Clock.currentTimeMillis) + LIFECYCLE_TIMEOUT_MS;
  const read = sdkCall("boat", box.id, () => (box.native as NativeRequests).request("GET", "/sandboxes/{sandboxId}")).pipe(
    Effect.catchReason("SandboxError", "SandboxNotFound", () =>
      Effect.fail(new SandboxError({
        provider: "boat",
        sandboxId: box.id,
        reason: new SandboxRuntimeNotStartedError("deleted"),
      }))),
    Effect.map((response) => Option.match(decodeBoatResponse(response), {
      onNone: (): BoatSandbox => ({}),
      onSome: ({ sandbox }) => sandbox ?? {},
    })),
  );
  const sandbox = yield* read.pipe(Effect.repeat({
    until: (sandbox) => done(sandbox) || Effect.map(Clock.currentTimeMillis, (now) => now > deadline),
    schedule: Schedule.spaced(LIFECYCLE_POLL_MS),
  }));
  if (done(sandbox)) return sandbox;
  const retrying = sandbox.stop?.status === "failing" ? " Boat is still retrying the disk save." : "";
  return yield* new SandboxError({
    provider: "boat",
    sandboxId: box.id,
    reason: new SandboxTimeout({
      message: `Boat did not ${action} the sandbox within ${LIFECYCLE_TIMEOUT_MS / 60_000} minutes.${retrying}`,
    }),
  });
});

const boatRequest = (box: Sandbox<unknown, Capability>, path: string) =>
  sdkCall("boat", box.id, () => (box.native as NativeRequests).request("POST", path));

export const startSdkSandbox = Effect.fnUntraced(function* (provider: SdkSandboxProvider, box: Sandbox<unknown, Capability>) {
  if (box.resume) {
    yield* sdkCall(provider, box.id, () => box.resume!());
  } else if (provider === "boat") {
    const sandbox = yield* waitForBoat(box, "stop", (current) => current.state !== "archiving");
    if (!BOAT_RUNNING.has(sandbox.state ?? "")) {
      if (!BOAT_STARTING.has(sandbox.state ?? "")) yield* boatRequest(box, "/sandboxes/{sandboxId}/resume");
      yield* waitForBoat(box, "resume", (current) => BOAT_RUNNING.has(current.state ?? ""));
    }
  }
});

export const stopSdkSandbox = Effect.fnUntraced(function* (provider: SdkSandboxProvider, box: Sandbox<unknown, Capability>) {
  if (box.pause) {
    yield* sdkCall(provider, box.id, () => box.pause!());
  } else if (provider === "boat") {
    let sandbox = yield* waitForBoat(box, "resume", (current) => !BOAT_STARTING.has(current.state ?? ""));
    if (BOAT_RUNNING.has(sandbox.state ?? "")) {
      yield* boatRequest(box, "/sandboxes/{sandboxId}/stop");
      sandbox = { state: "archiving" };
    }
    if (sandbox.state === "archiving") {
      yield* waitForBoat(box, "stop", (current) =>
        current.state === "archived" || current.state === "error" || current.stop?.status === "completed");
    }
  } else {
    return yield* new SandboxError({
      provider,
      sandboxId: box.id,
      reason: new SandboxRefused({ message: `${sandboxProviderLabel(provider)} sandboxes cannot stop.` }),
    });
  }
});

function sdkHandle(provider: SdkSandboxProvider, box: Sandbox<unknown, Capability>, name?: string): SandboxHandle {
  return {
    provider,
    id: box.id,
    name,
    snapshot: undefined,
    labels: box.labels,
    desktop: undefined,
    nativeShell: {
      exec: (command, options = {}) =>
        sdkCall(provider, box.id, () => box.run(command, {
          cwd: options.cwd,
          env: options.env,
          timeoutMs: options.timeoutSeconds ? options.timeoutSeconds * 1_000 : undefined,
        })).pipe(Effect.map((result) => ({
          exitCode: result.exitCode ?? COMMAND_TIMEOUT_EXIT_CODE,
          stdout: result.stdout,
          stderr: result.stderr,
          output: result.output,
        }))),
      writeFile: (path, contents) => sdkCall(provider, box.id, () => box.files.write(path, contents)),
      removeDirectory: (path) => sdkCall(provider, box.id, () => box.files.remove(path, { recursive: true })),
    },
    keepAlive: provider === "boat" ? Effect.void : sdkCall(provider, box.id, () => box.run("true")).pipe(Effect.asVoid),
    attach: Effect.succeed(box),
  };
}

function sdkProvider(target: { provider: SandboxProvider }): Effect.Effect<SdkSandboxProvider> {
  return isNativeSandboxProvider(target.provider)
    ? Effect.die(new Error(`${target.provider} is not a Sandbox SDK provider.`))
    : Effect.succeed(target.provider);
}

export class SdkSandboxes extends Context.Service<SdkSandboxes, SandboxDriver>()("@autopr/agent/sandbox/SdkSandboxes") {
  static readonly layerNoDeps = Layer.effect(SdkSandboxes, Effect.gen(function* () {
    const providers = yield* SdkProviders;

    const connect = (provider: SdkSandboxProvider, sandboxId: string, base = providers.make(provider)) =>
      sdkCall(provider, sandboxId, () => connectSandbox(bashProvider(base), sandboxId, { recoverSecrets: false }));

    const rawStatus = Effect.fnUntraced(function* (provider: SdkSandboxProvider, sandboxId: string) {
      if (provider === "freestyle") {
        const response = yield* providers.freestyleVmState(sandboxId);
        const state = Option.getOrUndefined(decodeFreestyleVm(response))?.state;
        if (state === "running") return "running" as const;
        return state === "paused" || state === "pausing" ? "paused" as const : "stopped" as const;
      }
      return (yield* sdkCall(provider, sandboxId, () => providers.make(provider).connect(sandboxId))).state;
    }, (effect) => effect.pipe(Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed("deleted" as const))));

    return SdkSandboxes.of({
      create: Effect.fn("SdkSandboxes.create")(function* (options) {
        const provider = yield* sdkProvider(options);
        const created = yield* sdkCall(provider, undefined, () => createSdkSandbox(bashProvider(providers.make(provider)), {
          labels: options.labels,
          from: options.snapshot,
          ...(provider === "boat" ? {} : {
            idleTimeoutMs: (provider === "instabox" ? INSTABOX_MIN_IDLE_MINUTES : SANDBOX_IDLE_MINUTES) * 60_000,
          }),
        }));
        return sdkHandle(provider, created, options.name);
      }),
      start: Effect.fn("SdkSandboxes.start")(function* (target: SandboxTarget) {
        const provider = yield* sdkProvider(target);
        const base = providers.make(provider);
        const info = yield* sdkCall(provider, target.sandboxId, () => base.connect(target.sandboxId));
        const box = yield* connect(provider, target.sandboxId, withKnownInfo(base, info));
        if (info.state !== "running") yield* startSdkSandbox(provider, box);
        return sdkHandle(provider, box);
      }),
      stop: Effect.fn("SdkSandboxes.stop")(function* (target: SandboxTarget) {
        const provider = yield* sdkProvider(target);
        const status = yield* rawStatus(provider, target.sandboxId);
        if (status === "running" || (provider === "boat" && status !== "deleted")) {
          yield* stopSdkSandbox(provider, yield* connect(provider, target.sandboxId));
        }
      }),
      status: Effect.fn("SdkSandboxes.status")(function* (target: SandboxTarget) {
        const state = yield* rawStatus(yield* sdkProvider(target), target.sandboxId);
        return {
          status: state === "running" ? "started" : state === "deleted" ? "unknown" : "stopped",
          rawState: state,
        } satisfies SandboxStatus;
      }),
      inspect: Effect.fn("SdkSandboxes.inspect")(function* (target: SandboxTarget) {
        const provider = yield* sdkProvider(target);
        const status = yield* rawStatus(provider, target.sandboxId);
        if (status !== "running") {
          return yield* new SandboxError({
            provider,
            sandboxId: target.sandboxId,
            reason: new SandboxRuntimeNotStartedError(status),
          });
        }
        return sdkHandle(provider, yield* connect(provider, target.sandboxId));
      }),
      fork: () => Effect.succeed(undefined),
      snapshot: Effect.fn("SdkSandboxes.snapshot")(function* (target: SandboxTarget) {
        const provider = yield* sdkProvider(target);
        const box = yield* connect(provider, target.sandboxId);
        if (!box.snapshot) return undefined;
        return (yield* sdkCall(provider, target.sandboxId, () => box.snapshot!({ expiresInMs: 0 }))).id;
      }),
      deleteSnapshot: Effect.fn("SdkSandboxes.deleteSnapshot")(function* (provider: SandboxProvider, snapshotId: string) {
        const sdkTarget = yield* sdkProvider({ provider });
        const base = providers.make(sdkTarget);
        if (base.deleteSnapshot) yield* sdkCall(sdkTarget, undefined, () => base.deleteSnapshot!(snapshotId));
      }),
      delete: Effect.fn("SdkSandboxes.delete")(function* (target: SandboxTarget) {
        const provider = yield* sdkProvider(target);
        yield* sdkCall(provider, target.sandboxId, () => providers.make(provider).destroy(target.sandboxId)).pipe(
          Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.void),
        );
      }),
    });
  }));

  static readonly layer = this.layerNoDeps.pipe(Layer.provide(SdkProviders.layer));
}
