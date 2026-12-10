import { type SandboxError, Sandboxes } from "@autopr/agent/sandbox";
import { DOCK_OFFLINE_WAIT_MS, isDockSandbox } from "@autopr/shared/dock";
import { wait } from "@trigger.dev/sdk";
import { Duration, Effect, Schema } from "effect";

import { waitForDevice } from "#/lib/dock-relay-server";

const WAIT_HOURS = Duration.toHours(Duration.millis(DOCK_OFFLINE_WAIT_MS));

export class DeviceWaitFailed extends Schema.TaggedError<DeviceWaitFailed>()("DeviceWaitFailed", {
  message: Schema.String,
}) {}

const waitpoint = <A>(work: () => PromiseLike<A>) => Effect.tryPromise({
  try: async () => await work(),
  catch: (cause) => new DeviceWaitFailed({ message: `Could not wait for this thread's device: ${cause instanceof Error ? cause.message : String(cause)}` }),
});

export const deviceOnline = Effect.fn("deviceOnline")(function* (sandboxId: string, runId: string): Effect.fn.Return<void, DeviceWaitFailed | SandboxError | Effect.Error<ReturnType<typeof waitForDevice>>, Sandboxes | Effect.Services<ReturnType<typeof waitForDevice>>> {
  if (!isDockSandbox(sandboxId)) return;
  const { status } = yield* Sandboxes.use((sandboxes) => sandboxes.status(sandboxId));
  if (status === "started") return;
  const token = yield* waitpoint(() => wait.createToken({ timeout: `${WAIT_HOURS}h`, idempotencyKey: `device:${runId}` }));
  if (!(yield* waitForDevice({ sandboxId, runId, url: token.url }))) return;
  yield* Effect.logInfo("Waiting for this thread's device to come back online");
  const woken = yield* waitpoint(() => wait.forToken<unknown>(token.id));
  if (!woken.ok) {
    return yield* new DeviceWaitFailed({
      message: `This thread's device stayed offline for ${WAIT_HOURS} hours, so the turn stopped. Run "autopr dock" on it and send a message, or continue the thread on the cloud.`,
    });
  }
});
