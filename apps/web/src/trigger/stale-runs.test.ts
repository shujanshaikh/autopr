import { vi } from "vite-plus/test";

const settled = vi.hoisted(() => new Map<string, "alive" | "settled" | "throw">());
vi.mock("@trigger.dev/sdk", () => ({ schedules: { task: (definition: unknown) => definition } }));
vi.mock("#/lib/server-runtime", () => ({ ServerRuntime: {} }));
vi.mock("#/lib/autopilot-server", () => ({ asServer: <A>(effect: A) => effect, asOwner: () => <A>(effect: A) => effect }));
vi.mock("#/lib/trigger-agent-run-server", async () => {
  const { Effect } = await import("effect");
  return {
    settleStaleRun: (run: { runId: string }) => settled.get(run.runId) === "throw"
      ? Effect.die(new Error("Trigger.dev did not answer"))
      : Effect.succeed(settled.get(run.runId)),
  };
});

import { it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Layer } from "effect";
import { describe, expect } from "vite-plus/test";

import { ConvexServer } from "#/lib/convex-server";
import { sweepStaleRuns } from "./stale-runs";

describe("sweeping runs whose worker stopped beating", () => {
  it.effect("moves every run it checked to the back of the queue, so unresolved runs cannot starve the rest", () => {
    const stale = ["run-alive", "run-dead", "run-unreachable"].map((runId) => ({
      projectId: "project-1",
      threadId: `thread-${runId}`,
      authorId: "owner",
      runId,
    }));
    settled.set("run-alive", "alive").set("run-dead", "settled").set("run-unreachable", "throw");
    const deferred: unknown[] = [];
    const call = (ref: FunctionReference<"query" | "mutation">, args: unknown) => Effect.sync(() => {
      const name = getFunctionName(ref);
      if (name === "threads:listStaleRuns") return stale;
      if (name === "threads:deferStaleRun") deferred.push(args);
      return null;
    });
    return Effect.gen(function* () {
      yield* (sweepStaleRuns() as Effect.Effect<void, unknown>);
      expect(deferred).toEqual(stale.map(({ threadId, runId }) => ({ threadId, runId })));
    }).pipe(Effect.provide(Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as never)));
  });
});
