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
import { Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";
import { describe, expect } from "vite-plus/test";

import { ConvexServer } from "./convex-server";
import { reconcileThreadWithTriggerRun, TriggerRuns, triggerRunFailureMessage } from "./trigger-agent-run-server";

describe("Trigger run error display", () => {
  it("uses the root stack exception instead of Trigger's generic wrapper", () => {
    expect(triggerRunFailureMessage({
      message: "trigger.dev internal error (TASK_RUN_UNCAUGHT_EXCEPTION)",
      stackTrace:
        "TimeoutError: The operation was aborted due to timeout\n" +
        "    at new DOMException (node:internal/per_context/domexception:76:18)",
    })).toBe("TimeoutError: The operation was aborted due to timeout");
  });

  it("preserves a specific task error", () => {
    expect(triggerRunFailureMessage({
      message: "The repository could not be cloned.",
      stackTrace: "Error: lower-level failure",
    })).toBe("The repository could not be cloned.");
  });

  it("skips source fragments before an uncaught exception header", () => {
    expect(triggerRunFailureMessage({
      message: "trigger.dev internal error (TASK_RUN_UNCAUGHT_EXCEPTION)",
      stackTrace:
        "const privateValue = loadInternalState();\n" +
        "                     ^\n\n" +
        "TypeError: loadInternalState is not a function\n" +
        "    at worker.ts:10:3",
    })).toBe("TypeError: loadInternalState is not a function");
  });

  it("uses the generic fallback when a stack has no exception header", () => {
    expect(triggerRunFailureMessage({
      message: "TASK_RUN_CRASHED",
      stackTrace: "internal source fragment\n    at worker.ts:10:3",
    })).toBe("Trigger.dev reported that the agent run failed.");
  });

  it("has a stable fallback when Trigger returns no error details", () => {
    expect(triggerRunFailureMessage(undefined)).toBe(
      "Trigger.dev reported that the agent run failed.",
    );
  });
});

describe("reconciling a run whose worker died", () => {
  const prompt = { promptId: "prompt-1", assistantMessageId: "assistant-1", runId: "run-1" };
  const deadRun = {
    isFailed: true,
    isCancelled: false,
    attemptCount: 1,
    payload: { options: { threadId: "thread-1", projectId: "project-1", assistantMessageId: "assistant-1", persistenceToken: "token" } },
  } as never;

  function convexWith(thread: Record<string, unknown>) {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.sync(() => {
      const name = getFunctionName(ref);
      calls.push({ name, args });
      if (name === "threads:get") return { threadId: "thread-1", ...thread };
      if (name === "threads:recoverHarnessRun") return true;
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

  it.effect("starts a worker that resumes the running prompt instead of recording a failure", () => {
    const convex = convexWith({ harnessPrompt: prompt, conversationId: "conversation-1" });
    triggered.length = 0;
    return Effect.gen(function* () {
      yield* reconcileThreadWithTriggerRun("thread-1", "run-1", deadRun);
      expect(triggered).toEqual([expect.objectContaining({
        payload: expect.objectContaining({ resume: { promptId: "prompt-1", conversationId: "conversation-1" } }),
        options: expect.objectContaining({ idempotencyKey: "agent-recovery:run-1", tags: ["project:project-1", "thread:thread-1"] }),
      })]);
      expect(convex.calls.map((call) => call.name)).toEqual(["threads:get", "threads:recoverHarnessRun"]);
    }).pipe(Effect.provide(convex.layer));
  });

  it.effect("records the failure when the dead run had not posted a prompt or used up its recoveries", () => {
    const fresh = convexWith({});
    const exhausted = convexWith({ harnessPrompt: { ...prompt, recoveries: 3 } });
    triggered.length = 0;
    return Effect.gen(function* () {
      yield* reconcileThreadWithTriggerRun("thread-1", "run-1", deadRun).pipe(Effect.provide(fresh.layer));
      yield* reconcileThreadWithTriggerRun("thread-1", "run-1", deadRun).pipe(Effect.provide(exhausted.layer));
      expect(triggered).toEqual([]);
      expect(fresh.calls.map((call) => call.name)).toContain("threads:recordAgentRunIssue");
      expect(exhausted.calls.map((call) => call.name)).toContain("threads:recordAgentRunIssue");
    });
  });
});
