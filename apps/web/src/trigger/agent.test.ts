import { it } from "@effect/vitest";
import { getFunctionName } from "convex/server";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import type { UIMessageChunk } from "ai";
import { describe, expect, vi } from "vite-plus/test";

import type { AgentTaskOptions } from "#/lib/trigger-agent-contract";

const triggered = vi.hoisted(() => [] as Array<{ id: string; payload: unknown; options: unknown }>);
vi.mock("@trigger.dev/sdk", () => ({
  task: <T>(definition: T) => definition,
  tasks: { trigger: async (id: string, payload: unknown, options: unknown) => {
    triggered.push({ id, payload, options });
    return { id: "run-next" };
  } },
  idempotencyKeys: { create: async (parts: string[]) => parts.join(":") },
  streams: { define: () => ({}) },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const wakes = vi.hoisted(() => [] as unknown[]);
vi.mock("#/lib/pilot-trigger", () => ({ triggerPilotWake: async (wake: unknown) => void wakes.push(wake) }));

import { AgentConvex, AgentConvexError, PersistenceGrantInvalid } from "#/trigger/convex";
import { AgentStreamError, AgentUIStream } from "#/trigger/streams";
import { readFileSync } from "node:fs";

import { HarnessTurn, harnessMessageParts, parseHarnessLine } from "@autopr/agent";
import { BoatApi, Sandboxes, SandboxError, SandboxProviderFailure } from "@autopr/agent/sandbox";
import { Stream } from "effect";
import { TestClock } from "effect/testing";

import { settleAgentRun, streamHarnessTurn } from "./agent";

const options = {
  threadId: "thread-1",
  assistantMessageId: "message-1",
  persistenceToken: "token-1",
} as AgentTaskOptions;
const run = { runId: "run-1", attempt: 1 };
const finishedTurn = Effect.succeed({ status: "finished" as const });

type ConvexAnswer = (name: string, args: Record<string, unknown>) => Effect.Effect<unknown, AgentConvexError | PersistenceGrantInvalid>;

function runServices(answer: ConvexAnswer = () => Effect.succeed(null)) {
  const convexCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const chunks: string[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(AgentConvex, AgentConvex.of({
      action: (ref, args) => {
        const name = getFunctionName(ref);
        convexCalls.push({ name, args });
        return answer(name, args) as never;
      },
    })),
    Layer.succeed(AgentUIStream, AgentUIStream.of({
      append: (chunk: UIMessageChunk) => Effect.sync(() => {
        chunks.push(chunk.type);
      }),
      pipe: (stream) => Effect.promise(async () => {
        for await (const chunk of stream) chunks.push(chunk.type);
      }),
    })),
  );
  return { layer, chunks, convexNames: () => convexCalls.map((call) => call.name), convexCalls };
}

const failure = new AgentStreamError({ cause: new Error("sandbox unavailable") });
const unreachable = new AgentConvexError({ message: "Convex is down" });

describe("settleAgentRun", () => {
  it.effect("marks a streamed run finished once", () => {
    const services = runServices();
    return Effect.gen(function* () {
      yield* settleAgentRun(options, run, finishedTurn);
      expect(services.chunks).toEqual(["start"]);
      expect(services.convexNames()).toEqual(["threads:markRunFinishedFromAgent"]);
      expect(wakes).toEqual([]);
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("wakes the Pilot when a crew thread's turn ends, finished or failed", () => {
    const crew = {
      ...options,
      userId: "owner",
      pilot: { role: "crew", threadId: "pilot-1", name: "Mobile", organizationId: "org-1" },
    } as AgentTaskOptions;
    const wake = { pilotThreadId: "pilot-1", authorId: "owner", organizationId: "org-1" };
    return Effect.gen(function* () {
      yield* settleAgentRun(crew, run, finishedTurn).pipe(Effect.provide(runServices().layer));
      expect(wakes).toEqual([wake]);
      yield* Effect.exit(settleAgentRun(crew, run, Effect.fail(failure))).pipe(Effect.provide(runServices().layer));
      expect(wakes).toEqual([wake, wake]);
      wakes.length = 0;
    });
  });

  it.effect("succeeds when the run already settled and its grant was consumed", () => {
    const services = runServices(() => Effect.fail(new PersistenceGrantInvalid()));
    return Effect.gen(function* () {
      yield* settleAgentRun(options, run, finishedTurn);
      expect(services.chunks).toEqual(["start"]);
      expect(services.convexNames()).toEqual(["threads:markRunFinishedFromAgent"]);
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("records a failed turn, closes its stream, and fails with the turn's error", () => {
    const services = runServices();
    return Effect.gen(function* () {
      expect(yield* Effect.flip(settleAgentRun(options, run, Effect.fail(failure)))).toBe(failure);
      expect(services.chunks).toEqual(["start", "finish"]);
      expect(services.convexNames()).toEqual(["threads:recordAgentRunIssueFromAgent"]);
      expect(services.convexCalls[0]?.args.issue).toMatchObject({ runId: "run-1", message: "sandbox unavailable" });
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("records the harness's own reason when the turn fails in the sandbox, without failing the run", () => {
    const services = runServices();
    return Effect.gen(function* () {
      yield* settleAgentRun(options, run, Effect.succeed({ status: "failed" as const, error: "OpenAI rejected the API key this sandbox uses for Codex." }));
      expect(services.chunks).toEqual(["start"]);
      expect(services.convexNames()).toEqual(["threads:recordAgentRunIssueFromAgent"]);
      expect(services.convexCalls[0]?.args.issue).toMatchObject({ message: "OpenAI rejected the API key this sandbox uses for Codex." });
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("marks a stopped turn cancelled", () => {
    const services = runServices();
    return Effect.gen(function* () {
      yield* settleAgentRun(options, run, Effect.succeed({ status: "interrupted" as const }));
      expect(services.convexCalls).toMatchObject([{ name: "threads:markRunFinishedFromAgent", args: { outcome: "cancelled" } }]);
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("marks a failed turn finished when its issue cannot be described", () => {
    const services = runServices();
    const undescribable = Object.create(null);
    return Effect.gen(function* () {
      expect(yield* Effect.flip(settleAgentRun(options, run, Effect.fail(undescribable)))).toBe(undescribable);
      expect(services.chunks).toEqual(["start", "finish"]);
      expect(services.convexNames()).toEqual(["threads:markRunFinishedFromAgent"]);
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("marks a failed turn finished when its issue cannot be recorded", () => {
    const services = runServices((name) =>
      name === "threads:recordAgentRunIssueFromAgent" ? Effect.fail(unreachable) : Effect.succeed(null));
    return Effect.gen(function* () {
      expect(yield* Effect.flip(settleAgentRun(options, run, Effect.fail(failure)))).toBe(failure);
      expect(services.convexNames()).toEqual([
        "threads:recordAgentRunIssueFromAgent",
        "threads:markRunFinishedFromAgent",
      ]);
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("fails with a failure to mark the run finished in place of the turn's own", () => {
    const services = runServices(() => Effect.fail(unreachable));
    return Effect.gen(function* () {
      expect(yield* Effect.flip(settleAgentRun(options, run, Effect.fail(failure)))).toBe(unreachable);
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("records a failure to mark a streamed run finished as its issue", () => {
    const services = runServices((name) =>
      name === "threads:markRunFinishedFromAgent" ? Effect.fail(unreachable) : Effect.succeed(null));
    return Effect.gen(function* () {
      expect(yield* Effect.flip(settleAgentRun(options, run, finishedTurn))).toBe(unreachable);
      expect(services.chunks).toEqual(["start"]);
      expect(services.convexNames()).toEqual([
        "threads:markRunFinishedFromAgent",
        "threads:recordAgentRunIssueFromAgent",
      ]);
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("neither records nor closes a cancelled turn, and tolerates its finish failing", () => {
    const services = runServices(() => Effect.fail(unreachable));
    return Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fiber = yield* settleAgentRun(options, run, Effect.andThen(Deferred.succeed(started, undefined), Effect.never)).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);

      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(services.chunks).toEqual(["start"]);
      expect(services.convexNames()).toEqual(["threads:markRunFinishedFromAgent"]);
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("treats a turn that ended with an abort as cancelled", () => {
    const services = runServices();
    const aborted = new AgentStreamError({ cause: new DOMException("The run was cancelled.", "AbortError") });
    return Effect.gen(function* () {
      expect(yield* Effect.flip(settleAgentRun(options, run, Effect.fail(aborted)))).toBe(aborted);
      expect(services.chunks).toEqual(["start"]);
      expect(services.convexNames()).toEqual(["threads:markRunFinishedFromAgent"]);
    }).pipe(Effect.provide(services.layer));
  });
});

const fixtureLines = (name: string) =>
  readFileSync(new URL(`../../../../packages/agent/src/harness/fixtures/${name}`, import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line): unknown => JSON.parse(line));

function harnessServices(lines: unknown[], promptStatus: string) {
  const services = runServices((name) => Effect.succeed(name === "threads:handOverRunFromAgent" ? true : null));
  const unavailable = Effect.fail(new SandboxError({ reason: new SandboxProviderFailure({ message: "no machine in this test" }) }));
  const layer = Layer.mergeAll(
    services.layer,
    Layer.succeed(BoatApi, BoatApi.of({
      request: (_method, path) => path.includes("/prompts/")
        ? Effect.succeed({ promptRun: { status: promptStatus, done: promptStatus !== "running" } })
        : Effect.succeed({}),
      lines: () => Stream.fromIterable(lines).pipe(Stream.concat(Stream.drain(Stream.fromEffect(Effect.sleep("1 minute"))))),
      connect: () => unavailable,
      destroy: () => Effect.void,
    })),
    Layer.mock(Sandboxes)({ session: () => unavailable }),
  );
  return { ...services, layer };
}

describe("streamHarnessTurn", () => {
  const resumed = {
    options: {
      ...options,
      projectId: "project-1",
      sandboxId: "machine-1",
      sandboxCacheKey: "cache",
      sandboxWorkDir: "/home/user/widget",
      userId: "owner",
      startedAt: 0,
      harness: { provider: "claude-code" as const },
    },
    prompt: { text: "Fix it", files: [] },
    resume: { promptId: "prompt-1", conversationId: "conversation-1" },
  };

  it.effect("lets a recovery worker settle the running prompt with every part exactly once", () => {
    const lines = fixtureLines("claude-tools.ndjson");
    const services = harnessServices(lines, "finished");
    const expected = new HarnessTurn();
    lines.flatMap((line) => parseHarnessLine(line) ?? []).forEach((line) => expected.apply(line));
    return Effect.gen(function* () {
      yield* settleAgentRun(resumed.options, { runId: "run-2", attempt: 1 }, streamHarnessTurn(resumed, "run-2"));
      expect(services.convexNames()).not.toContain("threads:recordHarnessPromptFromAgent");
      const persisted = services.convexCalls.filter((call) => call.name === "messages:patchAssistantFromAgent").at(-1);
      expect(persisted?.args.parts).toEqual(harnessMessageParts(expected.parts(true)));
      expect(services.chunks[0]).toBe("start");
      expect(services.chunks.at(-1)).toBe("finish");
      expect(services.chunks.filter((chunk) => chunk === "tool-input-available")).toHaveLength(6);
      expect(services.convexCalls.at(-1)).toMatchObject({ name: "threads:markRunFinishedFromAgent", args: { outcome: "succeeded" } });
    }).pipe(Effect.provide(services.layer));
  });

  it.effect("hands the turn to a new worker when its stream ends while the prompt still runs", () => {
    const lines = fixtureLines("claude-tools.ndjson").slice(0, 6);
    const services = harnessServices(lines, "running");
    triggered.length = 0;
    return Effect.gen(function* () {
      const running = yield* Effect.forkChild(settleAgentRun(resumed.options, { runId: "run-2", attempt: 1 }, streamHarnessTurn(resumed, "run-2")));
      yield* TestClock.adjust("51 minutes");
      yield* Fiber.join(running);
      expect(triggered).toEqual([expect.objectContaining({
        payload: expect.objectContaining({ resume: { promptId: "prompt-1", conversationId: "conversation-1" } }),
        options: expect.objectContaining({ idempotencyKey: "agent-handover:run-2" }),
      })]);
      expect(services.convexCalls.find((call) => call.name === "threads:handOverRunFromAgent")?.args)
        .toMatchObject({ fromRunId: "run-2", toRunId: "run-next", recovery: false });
      expect(services.convexNames()).not.toContain("threads:markRunFinishedFromAgent");
      expect(services.chunks).not.toContain("finish");
    }).pipe(Effect.provide(services.layer));
  });
});
