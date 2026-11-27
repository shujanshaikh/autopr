import { assert, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  legacySandboxFailure,
  SandboxError,
  SandboxProviderFailure,
  SandboxRuntimeNotStartedError,
} from "./errors";

describe("sandbox errors", () => {
  it("keeps the not-started error's shape that callers inspect", () => {
    const error = new SandboxRuntimeNotStartedError("stopped");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SandboxRuntimeNotStartedError);
    expect(error).toMatchObject({
      name: "SandboxRuntimeNotStartedError",
      code: "SANDBOX_RUNTIME_NOT_STARTED",
      state: "stopped",
      message: "The sandbox is not running (state: stopped).",
    });
    expect(new SandboxRuntimeNotStartedError().message).toBe("The sandbox is not running.");
  });

  it.effect("recovers one reason without matching messages", () => Effect.gen(function* () {
    const state = yield* Effect.fail(new SandboxError({
      provider: "e2b",
      sandboxId: "sandbox-1",
      reason: new SandboxRuntimeNotStartedError("paused"),
    })).pipe(Effect.catchReason("SandboxError", "SandboxRuntimeNotStartedError", (reason) => Effect.succeed(reason.state)));
    assert.strictEqual(state, "paused");
  }));

  it("hands Promise callers the provider's own error, or the reason when there is none", () => {
    const providerError = new TypeError("connection reset");
    const failure = new SandboxError({
      provider: "daytona",
      reason: new SandboxProviderFailure({ message: providerError.message, cause: providerError }),
    });
    expect(failure.message).toBe("connection reset");
    expect(legacySandboxFailure(failure)).toBe(providerError);

    const notStarted = new SandboxRuntimeNotStartedError("stopped");
    expect(legacySandboxFailure(new SandboxError({ provider: "boat", reason: notStarted }))).toBe(notStarted);
    expect(legacySandboxFailure("other")).toBe("other");
  });
});
