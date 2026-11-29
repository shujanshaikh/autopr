import { BoatCredentials } from "@autopr/agent/sandbox";
import { getFunctionName } from "convex/server";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { AgentConvex, withAgentBoat } from "#/trigger/convex";

describe("agent Boat credentials", () => {
  it("looks up Boat with the thread's newest grant, even from a source an earlier turn captured", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const convex = Layer.succeed(AgentConvex, AgentConvex.of({
      action: (ref, args) => Effect.sync(() => {
        calls.push({ name: getFunctionName(ref), args });
        return { accessToken: "boat_token", expiresAt: 1 } as never;
      }),
    }));
    const captureSource = Effect.map(Effect.service(BoatCredentials), Option.getOrThrow);

    const earlier = await Effect.runPromise(captureSource.pipe(
      withAgentBoat({ threadId: "thread-1", assistantMessageId: "message-1", persistenceToken: "turn-1" }),
      Effect.provide(convex),
    ));
    await Effect.runPromise(Effect.void.pipe(
      withAgentBoat({ threadId: "thread-1", assistantMessageId: "message-2", persistenceToken: "turn-2" }),
      Effect.provide(convex),
    ));
    const token = await Effect.runPromise(earlier);

    expect(Option.getOrThrow(token).accessToken).toBe("boat_token");
    expect(calls).toEqual([{
      name: "boatAccounts:accessTokenFromAgent",
      args: { threadId: "thread-1", assistantMessageId: "message-2", persistenceToken: "turn-2" },
    }]);
  });
});
