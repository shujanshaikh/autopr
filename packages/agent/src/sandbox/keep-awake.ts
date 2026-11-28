import { Duration, Effect, Schedule } from "effect";

import type { SandboxHandle } from "./handle";

const SANDBOX_KEEP_AWAKE_INTERVAL = Duration.seconds(30);
const SANDBOX_KEEP_AWAKE_DEADLINE = Duration.seconds(10);

export const keepSandboxAwake = (sandbox: SandboxHandle) =>
  sandbox.keepAlive.pipe(
    Effect.timeout(SANDBOX_KEEP_AWAKE_DEADLINE),
    Effect.catch((error) => Effect.logWarning("Could not keep the sandbox awake", error)),
    Effect.repeat(Schedule.spaced(SANDBOX_KEEP_AWAKE_INTERVAL)),
    Effect.forkScoped({ startImmediately: true }),
  );
