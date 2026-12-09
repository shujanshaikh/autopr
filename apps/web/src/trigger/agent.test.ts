import { it } from "@effect/vitest";
import { getFunctionName } from "convex/server";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { StreamProviderError, type UIMessageChunk } from "ai";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

import type { AgentTaskOptions, AgentTaskPayload } from "#/lib/trigger-agent-contract";

const triggered = vi.hoisted(() => [] as Array<{ id: string; payload: unknown; options: unknown }>);
const cancelled = vi.hoisted(() => [] as string[]);
vi.mock("@trigger.dev/sdk", () => ({
  task: <T>(definition: T) => definition,
  tasks: { trigger: async (id: string, payload: unknown, options: unknown) => {
    triggered.push({ id, payload, options });
    return { id: "run-next" };
  } },
  runs: { cancel: async (runId: string) => void cancelled.push(runId) },
  idempotencyKeys: { create: async (parts: string[]) => parts.join(":") },
  streams: { define: () => ({}) },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const wakes = vi.hoisted(() => [] as unknown[]);
vi.mock("#/lib/pilot-trigger", () => ({ triggerPilotWake: async (wake: unknown) => void wakes.push(wake) }));
const scripted = vi.hoisted(() => ({ model: undefined as unknown, selection: undefined as unknown }));
vi.mock("#/lib/agent-model-server", async () => {
  const { Effect } = await import("effect");
  return {
    userModel: (_userId: string, selection: unknown) => {
      scripted.selection = selection;
      return Effect.succeed({ model: scripted.model });
    },
  };
});
vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/model-price-server", async (importOriginal) => {
  const { Effect } = await import("effect");
  return {
    ...await importOriginal<typeof import("#/lib/model-price-server")>(),
    modelPrice: () => Effect.succeed({ input: 10, output: 50, cache_read: 1 }),
  };
});
vi.mock("#/lib/sandbox-github-signin-server", async () => {
  const { Effect } = await import("effect");
  return {
    githubTurnContext: () => "GitHub: git and gh are signed in as @octocat for this turn.",
    holdGithubLogin: () => Effect.succeed("octocat"),
    signInSandboxToGithub: () => Effect.succeed("octocat"),
    signOutSandboxFromGithub: () => Effect.void,
  };
});

import { Sandboxes, type SandboxSession } from "@autopr/agent/sandbox";
import { memorySession, promptText, scriptedModel } from "@autopr/agent/testing";

import { fakeWorkOSLayer } from "#/lib/workos-vault-store.fake";
import { AgentConvex, AgentConvexError, PersistenceGrantInvalid } from "#/trigger/convex";
import { AgentStreamError, AgentUIStream } from "#/trigger/streams";

import { settleAgentRun, streamAgentTurn } from "./agent";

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
  const sent: UIMessageChunk[] = [];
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
        sent.push(chunk);
      }),
      pipe: (stream) => Effect.tryPromise({
        try: async (signal) => {
          const reader = stream.getReader();
          signal.addEventListener("abort", () => void reader.cancel(), { once: true });
          for (let next = await reader.read(); !next.done; next = await reader.read()) sent.push(next.value);
        },
        catch: (cause) => new AgentStreamError({ cause }),
      }),
    })),
  );
  return {
    layer,
    sent,
    get chunks() {
      return sent.map((chunk) => chunk.type);
    },
    convexNames: () => convexCalls.map((call) => call.name),
    convexCalls,
  };
}

const failure = new AgentStreamError({ cause: new Error("sandbox unavailable") });
const unreachable = new AgentConvexError({ message: "Convex is down" });

describe("settleAgentRun", () => {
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

  it.effect("records a turn the model failed with the model's own error", () => {
    const services = runServices();
    const failed = Effect.succeed({ status: "failed" as const, error: new Error("invalid x-api-key") });
    return Effect.gen(function* () {
      yield* settleAgentRun(options, run, failed);
      expect(services.convexNames()).toEqual(["threads:recordAgentRunIssueFromAgent"]);
      expect(services.convexCalls[0]?.args.issue).toMatchObject({ runId: "run-1", message: "invalid x-api-key" });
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
});

const AGENTS_MD = "Run pnpm check before you finish.";

const machine = () => memorySession({
  handlers: {
    mkdir: () => 0,
    pnpm: ({ args, stdout }) => {
      stdout(`ran pnpm ${args.join(" ")}: 3 passed\n`);
      return 0;
    },
  },
  scripts: (command) => {
    if (command.includes("autopr-setup")) return "none\n";
    if (command.includes("AGENTS.md")) return `${AGENTS_MD.length}\n${Buffer.from(AGENTS_MD).toString("base64")}\n-\n\n`;
    return command.includes("SKILL.md") || command.includes("commit-tree") ? "" : undefined;
  },
});

const stored = (messageId: string, role: "user" | "assistant", parts: unknown[], metadata?: unknown) =>
  ({ messageId, role, parts, metadata });

function turnServices(session: SandboxSession, rows: unknown[], overrides: Record<string, unknown> = {}) {
  const services = runServices((name) => {
    if (name === "drive:agentMount") return Effect.fail(new AgentConvexError({ message: "no Drive in this test" }));
    if (name === "messages:listThreadFromAgent") return Effect.succeed({ threadId: "thread-1", title: "Widget", older: false, messages: rows });
    return Effect.succeed(name in overrides ? overrides[name] : null);
  });
  const layer = Layer.mergeAll(services.layer, Layer.mock(Sandboxes)({ session: () => Effect.succeed(session) }), fakeWorkOSLayer);
  const saves = () => services.convexCalls.filter((call) => call.name === "messages:patchAssistantFromAgent").map((call) => call.args);
  const savedParts = () => (saves().at(-1)?.parts ?? []) as Array<{ type: string; state?: string }>;
  return { ...services, chunks: () => services.sent.map((chunk) => chunk.type), layer, saves, savedParts };
}

const payload = (resume?: AgentTaskPayload["resume"]): AgentTaskPayload => ({
  options: {
    ...options,
    projectId: "project-1",
    userMessageId: "user-2",
    sandboxId: "machine-1",
    sandboxCacheKey: "cache",
    sandboxWorkDir: "/workspace",
    userId: "owner",
    startedAt: 1_000,
    repository: "acme/widget",
    repoBranch: "autopr/fix",
    model: { provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high" },
  },
  prompt: { text: "Add the note and run the tests", files: [] },
  ...(resume ? { resume } : {}),
});

const earlier = [
  stored("user-1", "user", [{ type: "text", text: "What does the widget do?" }]),
  stored("assistant-1", "assistant", [
    { type: "tool-run", toolCallId: "old", state: "output-available", input: { command: "ls" }, output: { text: "old-tool-output" } },
    { type: "text", text: "It renders the dashboard." },
  ]),
  stored("user-2", "user", [{ type: "text", text: "Add the note and run the tests" }]),
  stored("message-1", "assistant", []),
];

beforeEach(() => {
  triggered.length = 0;
  cancelled.length = 0;
});

const realPause = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
const waitUntil = (done: () => boolean) => realPause.pipe(Effect.repeat({ until: done }));
const overloaded = () => new StreamProviderError({ message: "Overloaded", statusCode: 529 });

describe("streamAgentTurn", () => {
  it.live("runs the model loop from the worker: tools act on the machine, and the reply is streamed and saved", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    const model = scriptedModel(
      { tool: "write_file", id: "call-1", input: { path: "notes.txt", content: "remember\n" } },
      { tool: "run", id: "call-2", input: { command: "pnpm test" } },
      { text: "Added notes.txt; the tests pass." },
    );
    scripted.model = model;
    const services = turnServices(session, earlier);

    yield* settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer));

    expect(scripted.selection).toEqual({ provider: "anthropic", model: "claude-opus-5-5", reasoningEffort: "high", cacheKey: "thread-1" });
    expect(new TextDecoder().decode(yield* Effect.promise(() => session.sdk.files.read("/workspace/notes.txt", { as: "bytes" })))).toBe("remember\n");

    const first = promptText(model, 0);
    expect(first).toContain("You are Autopr, a coding agent");
    expect(first).toContain("What does the widget do?");
    expect(first).toContain("It renders the dashboard.");
    expect(first).not.toContain("old-tool-output");
    expect(first).toContain("Repository acme/widget is checked out at /workspace on branch autopr/fix");
    expect(first).toContain(AGENTS_MD);
    expect(first).toContain("signed in as @octocat");
    expect(first).toContain("Add the note and run the tests");
    expect(model.doStreamCalls[0]?.tools?.map((tool) => tool.name)).toEqual(expect.arrayContaining(["run", "read_file", "edit_file", "thread_read", "sub-agent"]));
    expect(promptText(model, 2)).toContain("3 passed");

    expect(services.chunks()[0]).toBe("start");
    expect(services.chunks().at(-1)).toBe("finish");
    expect(services.chunks()).toEqual(expect.arrayContaining(["tool-input-available", "tool-output-available", "text-delta", "message-metadata"]));
    expect(services.chunks()).not.toContain("error");

    const saved = services.saves().at(-1);
    expect(services.savedParts().map((part) => [part.type, part.state])).toEqual([
      ["step-start", undefined],
      ["tool-write_file", "output-available"],
      ["step-start", undefined],
      ["tool-run", "output-available"],
      ["step-start", undefined],
      ["text", "done"],
    ]);
    expect(saved?.metadata).toMatchObject({ usage: { inputTokens: 300, outputTokens: 60, cachedInputTokens: 120 }, run: { startedAt: 1_000 } });
    expect(saved?.metrics).toEqual([expect.objectContaining({
      role: "builder", provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high",
      modelCalls: 3, inputTokens: 300, outputTokens: 60, fileEdits: 1, toolErrors: 0,
    })]);
    expect(services.convexCalls.at(-1)).toMatchObject({ name: "threads:markRunFinishedFromAgent", args: { outcome: "succeeded" } });
    expect(triggered).toEqual([]);
  }));

  it.live("saves what the turn did and records the provider's error when the model call fails", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    scripted.model = scriptedModel(
      { tool: "run", id: "call-1", input: { command: "pnpm test" } },
      { error: new Error("Your credit balance is too low.") },
    );
    const services = turnServices(session, earlier);

    yield* settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer));

    expect(services.savedParts().map((part) => part.type)).toEqual(["step-start", "tool-run"]);
    expect(services.chunks()).not.toContain("error");
    expect(services.chunks().at(-1)).toBe("finish");
    const issue = services.convexCalls.find((call) => call.name === "threads:recordAgentRunIssueFromAgent");
    expect(issue?.args.issue).toMatchObject({ runId: "run-1", message: "Your credit balance is too low." });
    expect(services.convexNames()).not.toContain("threads:markRunFinishedFromAgent");
  }));

  it.effect("moves the turn to a new worker at a step boundary when its time is up", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    const model = scriptedModel({ tool: "run", id: "call-1", input: { command: "pnpm test" } }, { text: "never asked" });
    scripted.model = model;
    const services = turnServices(session, earlier, { "threads:handOverRunFromAgent": true });

    yield* settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer));

    expect(model.doStreamCalls).toHaveLength(1);
    expect(services.savedParts().at(-1)).toMatchObject({ type: "tool-run", state: "output-available" });
    expect(triggered).toEqual([expect.objectContaining({
      payload: expect.objectContaining({ resume: { from: "run-1", handovers: 1, recoveries: 0 } }),
      options: expect.objectContaining({ idempotencyKey: "agent-handover:run-1" }),
    })]);
    expect(services.convexCalls.find((call) => call.name === "threads:handOverRunFromAgent")?.args)
      .toMatchObject({ fromRunId: "run-1", toRunId: "run-next" });
    expect(services.convexNames()).not.toContain("threads:markRunFinishedFromAgent");
    expect(services.chunks()).not.toContain("finish");
  }));

  it.live("continues a turn on a new worker from the saved parts without repeating them", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    const model = scriptedModel({ text: "Both steps are done." });
    scripted.model = model;
    const saved = [
      { type: "step-start" },
      { type: "tool-write_file", toolCallId: "call-1", state: "output-available", input: { path: "notes.txt", content: "remember\n" }, output: { text: "OK 0.0s\noutput:\nFile written." } },
      { type: "step-start" },
      { type: "tool-run", toolCallId: "call-2", state: "input-available", input: { command: "pnpm test" } },
    ];
    const rows = [...earlier.slice(0, 3), stored("message-1", "assistant", saved, {
      usage: { inputTokens: 200, outputTokens: 40, cost: { total: 0.5 } },
      helpers: { usage: { modelCalls: 4, inputTokens: 900, outputTokens: 70, cachedInputTokens: 0, cacheWriteTokens: 0, contextTokens: 0 }, durationMs: 12_000 },
    })];
    const services = turnServices(session, rows, { "threads:handOverRunFromAgent": true });

    yield* settleAgentRun(payload().options, { runId: "run-2", attempt: 1 }, streamAgentTurn(payload({ from: "run-1", handovers: 0, recoveries: 1 }), "run-2"))
      .pipe(Effect.provide(services.layer));

    expect(services.convexCalls[0]).toMatchObject({ name: "threads:handOverRunFromAgent", args: { fromRunId: "run-1", toRunId: "run-2" } });
    expect(services.convexNames()).not.toContain("threads:markTaskTurnStartedFromAgent");
    const prompt = promptText(model, 0);
    expect(prompt).toContain("File written.");
    expect(prompt).toContain("restarted before this call finished");
    expect(prompt).toContain("This turn moved to a new worker");
    expect(services.sent.filter((chunk) => chunk.type === "tool-input-available")).toHaveLength(2);
    expect(services.sent.filter((chunk) => chunk.type === "tool-output-error")).toHaveLength(1);

    const final = services.saves().at(-1);
    expect(services.savedParts().map((part) => [part.type, part.state])).toEqual([
      ["step-start", undefined],
      ["tool-write_file", "output-available"],
      ["step-start", undefined],
      ["tool-run", "output-error"],
      ["step-start", undefined],
      ["text", "done"],
    ]);
    expect(final?.metadata).toMatchObject({ usage: { inputTokens: 300, outputTokens: 60, cost: { total: expect.closeTo(0.50164, 8) } } });
    expect(final?.metrics).toEqual([
      expect.objectContaining({ role: "builder", modelCalls: 3 }),
      expect.objectContaining({ role: "subAgent", modelCalls: 4, inputTokens: 900, outputTokens: 70, durationMs: 12_000 }),
    ]);
    expect(services.convexCalls.at(-1)).toMatchObject({ name: "threads:markRunFinishedFromAgent", args: { outcome: "succeeded" } });
  }));

  it.live("leaves a turn unpriced when an earlier worker could not price its part", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    scripted.model = scriptedModel({ text: "Done." });
    const rows = [...earlier.slice(0, 3), stored("message-1", "assistant", [], { usage: { inputTokens: 200, outputTokens: 40 } })];
    const services = turnServices(session, rows, { "threads:handOverRunFromAgent": true });

    yield* settleAgentRun(payload().options, { runId: "run-2", attempt: 1 }, streamAgentTurn(payload({ from: "run-1", handovers: 1, recoveries: 0 }), "run-2"))
      .pipe(Effect.provide(services.layer));

    expect(services.saves().at(-1)?.metadata).toMatchObject({ usage: { inputTokens: 300 } });
    expect(services.saves().at(-1)?.metadata).not.toHaveProperty("usage.cost");
  }));

  it.live("saves what a stopped turn had done before it marks the run cancelled", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    scripted.model = scriptedModel({ tool: "run", id: "call-1", input: { command: "pnpm test" } }, { hang: true });
    const services = turnServices(session, earlier);

    const running = yield* Effect.forkChild(
      settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer)),
    );
    yield* Effect.sleep("20 millis").pipe(Effect.repeat({ until: () => services.chunks().includes("finish-step") }));
    yield* Fiber.interrupt(running);

    expect(services.savedParts().map((part) => [part.type, part.state])).toEqual([["step-start", undefined], ["tool-run", "output-available"]]);
    const names = services.convexNames();
    expect(names.at(-1)).toBe("threads:markRunFinishedFromAgent");
    expect(names.lastIndexOf("messages:patchAssistantFromAgent")).toBe(names.length - 2);
    expect(services.saves().at(-1)?.metadata).toMatchObject({ usage: { inputTokens: 100, cost: { total: expect.closeTo(0.00164, 8) } }, run: { startedAt: 1_000, durationSeconds: expect.any(Number) } });
    expect(services.convexCalls.at(-1)?.args).toMatchObject({ outcome: "cancelled" });
  }));

  it.live("does nothing on a replacement worker when the turn was stopped before it could take over", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    const model = scriptedModel({ text: "never asked" });
    scripted.model = model;
    const services = turnServices(session, earlier, { "threads:handOverRunFromAgent": false });

    yield* settleAgentRun(payload().options, { runId: "run-2", attempt: 1 }, streamAgentTurn(payload({ from: "run-1", handovers: 1, recoveries: 0 }), "run-2"))
      .pipe(Effect.provide(services.layer));

    expect(model.doStreamCalls).toHaveLength(0);
    expect(services.convexNames()).toEqual(["threads:handOverRunFromAgent"]);
    expect(services.chunks()).toEqual(["start"]);
  }));

  it.effect("stops a turn whose worker keeps failing instead of starting another one", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    scripted.model = scriptedModel({ tool: "run", id: "call-1", input: { command: "pnpm test" } });
    const services = turnServices(session, earlier, { "threads:handOverRunFromAgent": true });
    const broken = Layer.succeed(AgentUIStream, AgentUIStream.of({
      append: () => Effect.void,
      pipe: () => Effect.fail(new AgentStreamError({ cause: new Error("stream service down") })),
    }));

    const exit = yield* Effect.exit(streamAgentTurn(payload({ from: "run-3", handovers: 0, recoveries: 3 }), "run-4").pipe(
      Effect.provide(Layer.merge(services.layer, broken)),
    ));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(triggered).toEqual([]);
  }));

  it.live("retries a turn on a new worker after a short wait when the provider fails mid-turn in a way a retry may fix", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    scripted.model = scriptedModel({ tool: "run", id: "call-1", input: { command: "pnpm test" } }, { error: overloaded() });
    const services = turnServices(session, earlier, { "threads:handOverRunFromAgent": true });

    yield* settleAgentRun(payload().options, run, streamAgentTurn({ ...payload(), resume: undefined }, "run-1")).pipe(Effect.provide(services.layer));

    expect(services.savedParts().map((part) => [part.type, part.state])).toEqual([["step-start", undefined], ["tool-run", "output-available"]]);
    expect(triggered).toEqual([expect.objectContaining({
      payload: expect.objectContaining({ resume: { from: "run-1", handovers: 0, recoveries: 1 } }),
      options: expect.objectContaining({ idempotencyKey: "agent-handover:run-1", delay: "15s" }),
    })]);
    expect(services.convexNames()).not.toContain("threads:recordAgentRunIssueFromAgent");
    expect(services.convexNames()).not.toContain("threads:markRunFinishedFromAgent");
  }));

  it.live("records the provider's error once the turn has used up its retries", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    scripted.model = scriptedModel({ error: overloaded() });
    const services = turnServices(session, earlier, { "threads:handOverRunFromAgent": true });
    const resumed = payload({ from: "run-3", handovers: 0, recoveries: 3 });

    yield* settleAgentRun(resumed.options, { runId: "run-4", attempt: 1 }, streamAgentTurn(resumed, "run-4")).pipe(Effect.provide(services.layer));

    expect(triggered).toEqual([]);
    expect(services.convexCalls.find((call) => call.name === "threads:recordAgentRunIssueFromAgent")?.args.issue)
      .toMatchObject({ runId: "run-4", message: "Overloaded" });
  }));

  it.effect("cancels the new worker when the thread cannot be pointed at it", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    scripted.model = scriptedModel({ tool: "run", id: "call-1", input: { command: "pnpm test" } }, { text: "never asked" });
    const services = turnServices(session, earlier);
    const failing = Layer.succeed(AgentConvex, AgentConvex.of({
      action: (ref, args) => {
        const name = getFunctionName(ref);
        services.convexCalls.push({ name, args: args as Record<string, unknown> });
        if (name === "threads:handOverRunFromAgent") return Effect.fail(unreachable) as never;
        if (name === "messages:listThreadFromAgent") return Effect.succeed({ threadId: "thread-1", older: false, messages: earlier }) as never;
        if (name === "drive:agentMount") return Effect.fail(new AgentConvexError({ message: "no Drive in this test" })) as never;
        return Effect.succeed(null) as never;
      },
    }));

    const exit = yield* Effect.exit(streamAgentTurn(payload(), "run-1").pipe(Effect.provide(Layer.merge(services.layer, failing))));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(triggered).toHaveLength(1);
    expect(cancelled).toEqual(["run-next"]);
  }));

  it.effect("stops spending on a turn once the thread has moved on from it", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    const model = scriptedModel({ tool: "run", id: "call-1", input: { command: "pnpm test" } }, { hang: true });
    scripted.model = model;
    const services = turnServices(session, earlier);
    const movedOn = Layer.succeed(AgentConvex, AgentConvex.of({
      action: (ref, args) => {
        const name = getFunctionName(ref);
        services.convexCalls.push({ name, args: args as Record<string, unknown> });
        if (name === "messages:patchAssistantFromAgent") return Effect.fail(new PersistenceGrantInvalid()) as never;
        if (name === "messages:listThreadFromAgent") return Effect.succeed({ threadId: "thread-1", older: false, messages: earlier }) as never;
        if (name === "drive:agentMount") return Effect.fail(new AgentConvexError({ message: "no Drive in this test" })) as never;
        return Effect.succeed(null) as never;
      },
    }));
    const fresh = payload();
    yield* TestClock.setTime(Date.now());

    const running = yield* Effect.forkChild(
      settleAgentRun(fresh.options, run, streamAgentTurn(fresh, "run-1")).pipe(Effect.provide(Layer.merge(services.layer, movedOn))),
    );
    yield* waitUntil(() => model.doStreamCalls.length === 2);
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(running);

    expect(services.chunks().at(-1)).toBe("finish");
    expect(services.convexNames()).not.toContain("threads:recordAgentRunIssueFromAgent");
    expect(services.convexNames()).not.toContain("threads:markRunFinishedFromAgent");
  }));

  it.effect("stops a turn whose progress cannot be saved several times in a row, and says why", () => Effect.gen(function* () {
    const session = yield* Effect.promise(machine);
    const model = scriptedModel({ tool: "run", id: "call-1", input: { command: "pnpm test" } }, { hang: true });
    scripted.model = model;
    const services = turnServices(session, earlier);
    let failedSaves = 0;
    const flaky = Layer.succeed(AgentConvex, AgentConvex.of({
      action: (ref, args) => {
        const name = getFunctionName(ref);
        services.convexCalls.push({ name, args: args as Record<string, unknown> });
        if (name === "messages:patchAssistantFromAgent" && failedSaves < 6) {
          failedSaves += 1;
          return Effect.fail(unreachable) as never;
        }
        if (name === "messages:listThreadFromAgent") return Effect.succeed({ threadId: "thread-1", older: false, messages: earlier }) as never;
        if (name === "drive:agentMount") return Effect.fail(new AgentConvexError({ message: "no Drive in this test" })) as never;
        return Effect.succeed(null) as never;
      },
    }));
    const fresh = payload();
    yield* TestClock.setTime(Date.now());

    const running = yield* Effect.forkChild(
      settleAgentRun(fresh.options, run, streamAgentTurn(fresh, "run-1")).pipe(Effect.provide(Layer.merge(services.layer, flaky))),
    );
    yield* waitUntil(() => model.doStreamCalls.length === 2);
    for (let tick = 0; tick < 6; tick += 1) {
      yield* TestClock.adjust("5 seconds");
      yield* realPause;
    }
    yield* Fiber.join(running);

    expect(failedSaves).toBe(6);
    expect(services.saves().map((save) => save.agentSave)).toEqual(
      services.saves().map((_, index) => ({ runId: "run-1", seq: index + 1 })),
    );
    expect(services.savedParts().map((part) => part.type)).toEqual(["step-start", "tool-run"]);
    expect(services.convexCalls.find((call) => call.name === "threads:recordAgentRunIssueFromAgent")?.args.issue)
      .toMatchObject({ message: expect.stringContaining("could not save its progress") });
  }));
});
