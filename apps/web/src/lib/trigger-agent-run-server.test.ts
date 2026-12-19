import { vi } from "vite-plus/test";

const triggered = vi.hoisted(() => [] as Array<{ id: string; payload: unknown; options: unknown }>);
vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({
  runs: { retrieve: vi.fn(), cancel: vi.fn() },
  tasks: { trigger: async (id: string, payload: unknown, options: unknown) => {
    triggered.push({ id, payload, options });
    return { id: "run-2" };
  } },
  idempotencyKeys: { create: async (parts: string[]) => parts.join(":") },
}));

import { it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Layer, Option } from "effect";
import { HttpServerRequest } from "effect/http";
import { describe, expect } from "vite-plus/test";

import { ConvexServer } from "./convex-server";
import { reconcileThreadWithTriggerRun, cancelTurnWorker, TriggerRuns, triggerRunFailureMessage } from "./trigger-agent-run-server";

describe("Trigger run error display", () => {
  it("uses the root stack exception instead of Trigger's generic wrapper", () => {
    expect(triggerRunFailureMessage({
      message: "trigger.dev internal error (TASK_RUN_UNCAUGHT_EXCEPTION)",
      stackTrace:
        "TimeoutError: The operation was aborted due to timeout\n" +
        "    at new DOMException (node:internal/per_context/domexception:76:18)",
    })).toBe("TimeoutError: The operation was aborted due to timeout");
  });
});

describe("reconciling a run whose worker died", () => {
  const run = { status: "running", assistantMessageId: "assistant-1", runId: "run-1" };
  const options = { threadId: "thread-1", projectId: "project-1", assistantMessageId: "assistant-1", persistenceToken: "token" };
  const deadRun = (resume?: { from: string; handovers: number; recoveries: number }) => ({
    isFailed: true,
    isCancelled: false,
    attemptCount: 1,
    payload: { options, ...(resume ? { resume } : {}) },
  }) as never;

  function convexWith(thread: Record<string, unknown>, wakeTargets: string[] = []) {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.sync(() => {
      const name = getFunctionName(ref);
      calls.push({ name, args });
      if (name === "threads:get") return { threadId: "thread-1", ...thread };
      if (name === "threads:recoverRun") return true;
      if (name === "subagents:wakeTargets") return { authorId: "owner", threadIds: wakeTargets };
      return null;
    });
    return {
      calls,
      layer: Layer.mergeAll(
        Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as never),
        Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("https://autopr.test/"))),
        Layer.succeed(TriggerRuns, { cancel: () => Effect.void } as never),
      ),
    };
  }

  it.effect("starts a worker that continues the turn instead of recording a failure", () => {
    const convex = convexWith({ run });
    triggered.length = 0;
    return Effect.gen(function* () {
      yield* reconcileThreadWithTriggerRun("thread-1", "run-1", deadRun({ from: "run-0", handovers: 2, recoveries: 1 }));
      expect(triggered).toEqual([expect.objectContaining({
        payload: expect.objectContaining({ options, resume: { from: "run-1", handovers: 2, recoveries: 2 } }),
        options: expect.objectContaining({ idempotencyKey: "agent-recovery:run-1", tags: ["project:project-1", "thread:thread-1"] }),
      })]);
      expect(convex.calls.map((call) => call.name)).toEqual(["threads:get", "threads:recoverRun"]);
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("wakes the parent for a report released by cancellation before worker startup", () => {
    const convex = convexWith({}, ["parent"]);
    triggered.length = 0;
    return Effect.gen(function* () {
      const cancelled = { isCancelled: true, metadata: { assistantMessageId: "assistant-1" } };
      yield* reconcileThreadWithTriggerRun("thread-1", "run-1", cancelled as never);
      expect(convex.calls).toContainEqual({ name: "subagents:wakeTargets", args: { threadId: "thread-1", runId: "run-1", stopped: true } });
      expect(triggered).toMatchObject([{ id: "autopr-subagent-wake", payload: { threadId: "parent", authorId: "owner" } }]);
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("records the failure when the thread moved on or the turn used up its recoveries", () => {
    const settled = convexWith({});
    const exhausted = convexWith({ run });
    triggered.length = 0;
    return Effect.gen(function* () {
      yield* reconcileThreadWithTriggerRun("thread-1", "run-1", deadRun()).pipe(Effect.provide(settled.layer));
      yield* reconcileThreadWithTriggerRun("thread-1", "run-1", deadRun({ from: "run-0", handovers: 0, recoveries: 3 })).pipe(Effect.provide(exhausted.layer));
      expect(triggered).toEqual([]);
      expect(settled.calls.map((call) => call.name)).toContain("threads:recordAgentRunIssue");
      expect(exhausted.calls.map((call) => call.name)).toContain("threads:recordAgentRunIssue");
    });
  });
});

describe("cancelling a turn's worker", () => {
  it.effect("cancels the run, marks the turn cancelled, and does not wake a Pilot the user stopped", () => {
    const cancelled: string[] = [];
    const finished: Array<Record<string, unknown>> = [];
    const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.sync(() => {
      const name = getFunctionName(ref);
      if (name === "threads:get") return { threadId: "thread-1", authorId: "owner", pilot: {} };
      if (name === "threads:markRunFinished") finished.push(args);
      return null;
    });
    const run = { taskIdentifier: "autopr-agent", tags: ["project:project-1", "thread:thread-1"], isCancelled: true, isFailed: false, isCompleted: true, metadata: { assistantMessageId: "assistant-1" } };
    const layer = Layer.mergeAll(
      Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as never),
      Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("https://autopr.test/"))),
      Layer.succeed(TriggerRuns, {
        cancel: (runId: string) => Effect.sync(() => void cancelled.push(runId)),
        retrieve: () => Effect.succeed(Option.some(run)),
      } as never),
    );
    return Effect.gen(function* () {
      const result = yield* cancelTurnWorker({ projectId: "project-1", threadId: "thread-1" }, "run-2", { recover: false });
      expect(result).toMatchObject({ isCancelled: true });
      expect(cancelled).toEqual(["run-2"]);
      expect(finished).toEqual([{ threadId: "thread-1", runId: "run-2", cancelledAssistantMessageId: "assistant-1" }]);
      expect(triggered).toEqual([]);
      yield* reconcileThreadWithTriggerRun("thread-1", "run-2", { ...run, isCancelled: false } as never).pipe(Effect.provide(layer));
      expect(triggered).toHaveLength(1);
      triggered.length = 0;
    }).pipe(Effect.provide(layer));
  });
});
