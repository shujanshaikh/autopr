import { describe, expect, it } from "@effect/vitest";
import { ConvexError, type Value } from "convex/values";
import { Effect, Schema } from "effect";

import { ClientError, ConvexFailure, reportAs, toThrown } from "./errors";

class ProviderDown extends Schema.TaggedError<ProviderDown>()("ProviderDown", { message: Schema.String }) {}

const convexError = new ConvexError({ code: "PROJECT_SANDBOX_NOT_READY" });

describe("errors at the Convex edge", () => {
  it("throws client errors and Convex's own errors as the client has always seen them", () => {
    expect((toThrown(new ClientError({ code: "UNAUTHORIZED" })) as ConvexError<Value>).data).toEqual({ code: "UNAUTHORIZED" });
    expect((toThrown(new ClientError({ code: "X", message: "why" })) as ConvexError<Value>).data)
      .toEqual({ code: "X", message: "why" });
    expect(toThrown(ConvexFailure.fromCause(convexError))).toBe(convexError);
    const other = new ProviderDown({ message: "down" });
    expect(toThrown(other)).toBe(other);
  });

  it.effect("reports a provider failure under the action's code, keeping codes the client knows", () => Effect.gen(function* () {
    const provider = yield* Effect.flip(Effect.fail(new ProviderDown({ message: "down" })).pipe(reportAs("SANDBOX_START_FAILED")));
    expect(provider).toMatchObject({ code: "SANDBOX_START_FAILED", message: "down" });

    const known = ConvexFailure.fromCause(convexError);
    expect(yield* Effect.flip(Effect.fail(known).pipe(reportAs("SANDBOX_START_FAILED")))).toBe(known);

    const wrapped = yield* Effect.flip(Effect.fail(known).pipe(reportAs("SANDBOX_STOP_FAILED", { all: true })));
    expect(wrapped).toMatchObject({ code: "SANDBOX_STOP_FAILED", message: convexError.message });

    const internal = ConvexFailure.fromCause(new Error("database unavailable"));
    expect(yield* Effect.flip(Effect.fail(internal).pipe(reportAs("SANDBOX_START_FAILED"))))
      .toMatchObject({ code: "SANDBOX_START_FAILED", message: "database unavailable" });
  }));
});
