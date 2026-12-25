import { it } from "@effect/vitest";
import { getFunctionName } from "convex/server";
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

import type { AgentTaskOptions, AgentTaskPayload } from "#/lib/trigger-agent-contract";

const triggered = vi.hoisted(() => [] as Array<{ id: string; payload: unknown; options: unknown }>);
const triggerApi = vi.hoisted(() => ({ refuses: false }));
vi.mock("@trigger.dev/sdk", () => ({
  task: <T>(definition: T) => definition,
  tasks: { trigger: async (id: string, payload: unknown, options: unknown) => {
    if (triggerApi.refuses && id === "autopr-agent") throw new Error("Trigger.dev is unavailable");
    triggered.push({ id, payload, options });
    return { id: "run-next" };
  } },
  runs: { cancel: async () => undefined },
  idempotencyKeys: { create: async (parts: string[]) => parts.join(":") },
  streams: { define: () => ({}) },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const worker = vi.hoisted(() => ({ layer: undefined as unknown }));
vi.mock("#/trigger/runtime", async () => {
  const { Effect } = await import("effect");
  return {
    WorkerRuntime: {
      runPromise: (effect: Effect.Effect<unknown>, options?: Effect.RunOptions) =>
        Effect.runPromise(Effect.provide(effect, worker.layer as Layer.Layer<never>), options),
    },
  };
});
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
    modelListing: () => Effect.succeed({ price: { input: 10, output: 50, cache_read: 1 }, inputLimit: undefined }),
  };
});
const signInBoatTokens = vi.hoisted(() => [] as unknown[]);
const github = vi.hoisted(() => ({ signIn: undefined as unknown, signOut: undefined as unknown }));
vi.mock("#/lib/sandbox-github-signin-server", async (importOriginal) => {
  const { Effect, Option } = await import("effect");
  const { BoatCredentials } = await import("@autopr/agent/sandbox");
  return {
    ...await importOriginal<typeof import("#/lib/sandbox-github-signin-server")>(),
    signInSandboxToGithub: () => Effect.gen(function* () {
      const boat = yield* Effect.service(BoatCredentials);
      signInBoatTokens.push(Option.isSome(boat) ? Option.getOrNull(yield* boat.value)?.accessToken : undefined);
      return yield* github.signIn as Effect.Effect<string | undefined, Error>;
    }),
    signOutSandboxFromGithub: () => github.signOut,
  };
});
const pilotBase = vi.hoisted(() => ({ note: undefined as unknown }));
vi.mock("#/lib/pilot-server", async (importOriginal) => ({
  ...await importOriginal<typeof import("#/lib/pilot-server")>(),
  pilotBaseNote: () => pilotBase.note,
}));

import { SandboxError, SandboxProviderFailure, Sandboxes, type SandboxSession } from "@autopr/agent/sandbox";
import { memorySession, promptText, scriptedModel } from "@autopr/agent/testing";

import { fakeWorkOSLayer } from "#/lib/workos-vault-store.fake";
import { AgentConvex, AgentConvexError, PersistenceGrantInvalid, withAgentBoat } from "#/trigger/convex";
import { AgentStreamError, AgentUIStream } from "#/trigger/streams";

import { agentTask, settleAgentRun, streamAgentTurn } from "./agent";

const options = {
  threadId: "thread-1",
  assistantMessageId: "message-1",
  persistenceToken: "token-1",
} as AgentTaskOptions;
const run = { runId: "run-1", attempt: 1 };
const finishedTurn = Effect.succeed({ status: "finished" as const });

type ConvexAnswer = (name: string, args: Record<string, unknown>) => Effect.Effect<unknown, AgentConvexError | PersistenceGrantInvalid>;

const RUN_ENDS = new Set(["threads:markRunFinishedFromAgent", "threads:recordAgentRunIssueFromAgent"]);
const settled = (wake: string[] = [], reports: { crewReportsWaiting?: boolean; wakeNow?: string[] } = {}): ConvexAnswer => (name) =>
  Effect.succeed(RUN_ENDS.has(name) ? { autopilot: null, wake, ...reports } : null);

function runServices(answer: ConvexAnswer = settled()) {
  const convexCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const sent: UIMessageChunk[] = [];
  const writes: Array<UIMessageChunk["type"] | "pipe"> = [];
  const order: string[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(AgentConvex, AgentConvex.of({
      action: (ref, args) => {
        const name = getFunctionName(ref);
        convexCalls.push({ name, args });
        return Effect.tap(answer(name, args), () => Effect.sync(() => order.push(name))) as never;
      },
    })),
    Layer.succeed(AgentUIStream, AgentUIStream.of({
      append: (chunk: UIMessageChunk) => Effect.sync(() => {
        writes.push(chunk.type);
        order.push(chunk.type);
        sent.push(chunk);
      }),
      pipe: (stream) => Effect.tryPromise({
        try: async (signal) => {
          writes.push("pipe");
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
    writes,
    order,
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

  it.effect("leaves a Pilot the user stopped alone, and wakes one that finished for the reports that came in", () => {
    const pilot = { ...options, userId: "owner", pilot: { role: "pilot", threadId: "pilot-1", name: "Mobile" } } as AgentTaskOptions;
    return Effect.gen(function* () {
      yield* Effect.exit(settleAgentRun(pilot, run, Effect.interrupt)).pipe(Effect.provide(runServices().layer));
      expect(wakes).toEqual([]);
      yield* settleAgentRun(pilot, run, finishedTurn).pipe(Effect.provide(runServices().layer));
      expect(wakes).toHaveLength(1);
      wakes.length = 0;
    });
  });

  it.effect.each([
    { ended: "finished", turn: finishedTurn },
    { ended: "failed", turn: Effect.succeed({ status: "failed" as const, error: failure }) },
  ])("wakes a Pilot whose turn $ended unless Convex says no crew report is waiting", ({ turn }) => {
    const as = (role: "pilot" | "crew") =>
      ({ ...options, userId: "owner", pilot: { role, threadId: "pilot-1", name: "Mobile" } }) as AgentTaskOptions;
    const wakesFor = Effect.fnUntraced(function* (role: "pilot" | "crew", crewReports: { crewReportsWaiting?: boolean }) {
      wakes.length = 0;
      yield* settleAgentRun(as(role), run, turn).pipe(Effect.provide(runServices(settled([], crewReports)).layer));
      return wakes.splice(0).length;
    });
    return Effect.gen(function* () {
      expect(yield* wakesFor("pilot", { crewReportsWaiting: false })).toBe(0);
      expect(yield* wakesFor("pilot", { crewReportsWaiting: true })).toBe(1);
      expect(yield* wakesFor("pilot", {})).toBe(1);
      expect(yield* wakesFor("crew", { crewReportsWaiting: false })).toBe(1);
      expect(yield* wakesFor("crew", {})).toBe(1);
    });
  });

  it.effect.each([
    { deployed: "says which reports have nothing to wait for", wakeNow: ["parent-1"] },
    { deployed: "is older and does not say", wakeNow: undefined },
  ])("wakes every thread the turn owes a subagent report when Convex $deployed", ({ wakeNow }) => {
    const owner = { ...options, userId: "owner", organizationId: "org-1" } as AgentTaskOptions;
    const wake = (threadId: string, now: boolean) => ({
      id: "autopr-subagent-wake",
      payload: { threadId, authorId: "owner", organizationId: "org-1" },
      options: {
        concurrencyKey: threadId,
        ...(now ? {} : { debounce: { key: `subagents-${threadId}`, delay: "5s", maxDelay: "30s" } }),
      },
    });
    return Effect.gen(function* () {
      for (const turn of [finishedTurn, Effect.succeed({ status: "failed" as const, error: failure })]) {
        triggered.length = 0;
        yield* settleAgentRun(owner, run, turn).pipe(Effect.provide(runServices(settled(["parent-1", "parent-2"], { wakeNow })).layer));
        expect(triggered).toEqual([wake("parent-1", wakeNow !== undefined), wake("parent-2", false)]);
      }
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
      name === "threads:recordAgentRunIssueFromAgent" ? Effect.fail(unreachable) : settled()(name, {}));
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

const machine = (onTest: () => void = () => undefined, answer: (command: string) => string | undefined = () => undefined) => memorySession({
  handlers: {
    mkdir: () => 0,
    pnpm: ({ args, stdout }) => {
      onTest();
      stdout(`ran pnpm ${args.join(" ")}: 3 passed\n`);
      return 0;
    },
  },
  scripts: (command) => {
    const answered = answer(command);
    if (answered !== undefined) return answered;
    if (command.includes("autopr-setup")) return "none\n";
    if (command.includes("AGENTS.md")) return `${AGENTS_MD.length}\n${Buffer.from(AGENTS_MD).toString("base64")}\n-\n\n`;
    return command.includes("SKILL.md") || command.includes("commit-tree") ? "" : undefined;
  },
});

const stored = (messageId: string, role: "user" | "assistant", parts: unknown[], metadata?: unknown) =>
  ({ messageId, role, parts, metadata });

function turnServices(session: SandboxSession, rows: unknown[], overrides: Record<string, unknown> = {}, failedLoads = 0) {
  const services = runServices((name) => {
    if (name === "drive:agentMount" && !(name in overrides)) return Effect.fail(new AgentConvexError({ message: "no Drive in this test" }));
    if (name === "messages:listThreadFromAgent" && failedLoads > 0) {
      failedLoads -= 1;
      return Effect.fail(new AgentConvexError({ message: "Server Error" }));
    }
    if (name === "messages:listThreadFromAgent") return Effect.succeed(name in overrides ? overrides[name] : { supportsLiveToolContent: true, threadId: "thread-1", title: "Widget", older: false, messages: rows });
    if (name === "threads:markTaskTurnStartedFromAgent") return Effect.succeed(name in overrides ? overrides[name] : true);
    if (name === "messages:patchAssistantFromAgent") return Effect.succeed({ status: "saved", pieces: [], flushed: 0 });
    return name in overrides ? Effect.succeed(overrides[name]) : settled()(name, {});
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
    canStartSubagents: true,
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
    { type: "tool-bash", toolCallId: "old", state: "output-available", input: { command: "ls" }, output: { ok: true, text: "old-tool-output" } },
    { type: "text", text: "It renders the dashboard." },
  ]),
  stored("user-2", "user", [{ type: "text", text: "Add the note and run the tests" }]),
  stored("message-1", "assistant", []),
];

beforeEach(() => {
  triggered.length = 0;
  triggerApi.refuses = false;
  wakes.length = 0;
  github.signIn = Effect.succeed("octocat");
  github.signOut = Effect.void;
});

describe("streamAgentTurn", () => {
  it.live("runs the model loop from the worker: tools act on the machine, and the reply is streamed and saved", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    const model = scriptedModel(
      { tool: "write", id: "call-1", input: { path: "notes.txt", content: "remember\n" } },
      { tool: "bash", id: "call-2", input: { command: "pnpm test" } },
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
    expect(first).toContain("old-tool-output");
    expect(first).toContain("Repository acme/widget is checked out at /workspace on branch autopr/fix");
    expect(first).toContain(AGENTS_MD);
    expect(first).toContain("signed in as @octocat");
    expect(first).toContain("Add the note and run the tests");
    expect(model.doStreamCalls[0]?.tools?.map((tool) => tool.name)).toEqual(expect.arrayContaining(["bash", "read", "edit", "write", "thread_read", "subagent_draft"]));
    expect(promptText(model, 2)).toContain("3 passed");

    expect(services.chunks()[0]).toBe("start");
    expect(services.chunks().at(-1)).toBe("finish");
    expect(services.chunks()).toEqual(expect.arrayContaining(["tool-input-available", "tool-output-available", "text-delta"]));
    expect(services.chunks()).not.toContain("error");

    const saved = services.saves().at(-1);
    expect(services.savedParts().map((part) => [part.type, part.state])).toEqual([
      ["step-start", undefined],
      ["tool-write", "output-available"],
      ["step-start", undefined],
      ["tool-bash", "output-available"],
      ["step-start", undefined],
      ["text", "done"],
    ]);
    expect(saved?.metadata).toMatchObject({ usage: { inputTokens: 300, outputTokens: 60, cachedInputTokens: 120 }, contextUsage: { totalTokens: 120, limit: expect.any(Number) }, run: { startedAt: 1_000 } });
    expect(saved?.metrics).toEqual([expect.objectContaining({
      role: "builder", provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high",
      modelCalls: 3, inputTokens: 300, outputTokens: 60, fileEdits: 1, toolErrors: 0,
    })]);
    expect(services.convexCalls.at(-1)).toMatchObject({ name: "threads:markRunFinishedFromAgent", args: { outcome: "succeeded" } });
    expect(triggered).toEqual([]);
  }));

  it.live("ends the stream with one finish chunk that carries the saved metadata, after the reply and the Drive are saved", () => Effect.gen(function* () {
    let driveListings = 0;
    const session = yield* Effect.promise(() => machine(() => undefined, (command) => {
      if (command.includes("--autopr-drive-hashes--")) {
        driveListings += 1;
        return driveListings === 1
          ? "--autopr-drive-hashes--\n"
          : `5\tpersonal/notes.md\n--autopr-drive-hashes--\n${"a".repeat(64)}  personal/notes.md\n`;
      }
      return command.includes(".state.json") ? "" : undefined;
    }));
    scripted.model = scriptedModel({ text: "Done." });
    const services = turnServices(session, earlier, {
      "drive:agentMount": { usedBytes: 0, quotaBytes: 100, files: [] },
      "drive:agentPrepareUploads": { status: "ready", uploads: [] },
      "drive:agentCommit": { status: "saved", usedBytes: 0, conflicts: [], unstagedKeys: [], deletesApplied: false },
    });

    yield* settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer));

    expect(services.writes).toEqual(["start", "pipe", "finish"]);
    expect(services.order.slice(-5)).toEqual([
      "messages:patchAssistantFromAgent",
      "drive:agentPrepareUploads",
      "drive:agentCommit",
      "finish",
      "threads:markRunFinishedFromAgent",
    ]);

    const metadata = services.saves().at(-1)?.metadata;
    expect(services.sent.at(-1)).toEqual({ type: "finish", messageMetadata: metadata });
    const read = (chunks: UIMessageChunk[]) => Effect.promise(async () => {
      const messages: UIMessage[] = await Array.fromAsync(readUIMessageStream({
        stream: new ReadableStream<UIMessageChunk>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        terminateOnError: true,
      }));
      return messages.at(-1);
    });
    const message = yield* read(services.sent);
    expect(message).toMatchObject({ id: "message-1", metadata });
    expect(message).toEqual(yield* read([
      ...services.sent.slice(0, -1),
      { type: "message-metadata", messageMetadata: metadata },
      { type: "finish" },
    ]));
  }));

  it.live("signs the machine in to GitHub on the Boat account the thread's owner connected", () => Effect.gen(function* () {
    signInBoatTokens.length = 0;
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel({ text: "Done." });
    const services = turnServices(session, earlier, {
      "boatAccounts:accessTokenFromAgent": { accessToken: "boat_user", expiresAt: Date.now() + 3_600_000 },
    });

    yield* streamAgentTurn(payload(), "run-1").pipe(withAgentBoat(options), Effect.provide(services.layer));

    expect(signInBoatTokens).toEqual(["boat_user"]);
  }));

  it.live("prepares the turn while the machine signs in to GitHub, but holds setup, the snapshot and the model until it has", () => Effect.gen(function* () {
    const events: string[] = [];
    const session = yield* Effect.promise(() => machine(() => undefined, (command) => {
      if (command.includes("autopr-setup")) {
        const running = command.includes("timeout -k");
        events.push(running ? "setup run" : "setup checked");
        return running ? "ran 0 /workspace/.git/autopr-setup.log\n" : "";
      }
      if (command.includes("commit-tree")) events.push("snapshot");
      if (command.includes("AGENTS.md")) events.push("instructions read");
      return undefined;
    }));
    const model = scriptedModel({ text: "Done." });
    scripted.model = model;
    const services = turnServices(session, earlier);
    github.signIn = Effect.gen(function* () {
      yield* Effect.sleep("5 millis").pipe(Effect.repeat({
        until: () => events.includes("instructions read") && services.convexNames().includes("messages:listThreadFromAgent"),
      }));
      yield* Effect.sleep("50 millis");
      expect(model.doStreamCalls).toHaveLength(0);
      events.push("signed in");
      return "octocat";
    });

    yield* streamAgentTurn(payload(), "run-1").pipe(Effect.provide(services.layer), Effect.timeout("5 seconds"));

    expect(events.slice(0, events.indexOf("signed in"))).toEqual(expect.arrayContaining(["setup checked", "instructions read"]));
    expect(events.slice(events.indexOf("signed in"))).toEqual(["signed in", "setup run", "snapshot"]);
    expect(promptText(model, 0)).toContain("signed in as @octocat");
  }));

  it.live("signs the machine out again when the turn is stopped while it is still signing in", () => Effect.gen(function* () {
    const events: string[] = [];
    const session = yield* Effect.promise(() => machine(() => undefined, (command) => {
      if (command.includes("timeout -k") || command.includes("commit-tree")) events.push("machine set up");
      return undefined;
    }));
    const model = scriptedModel({ text: "never asked" });
    scripted.model = model;
    const services = turnServices(session, earlier);
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    github.signIn = Effect.gen(function* () {
      events.push("sign in started");
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(finish);
      events.push("signed in");
      return "octocat";
    });
    github.signOut = Effect.sync(() => void events.push("signed out"));

    const running = yield* Effect.forkChild(
      settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer)),
    );
    yield* Deferred.await(started);
    yield* Effect.sleep("50 millis");
    const stopping = yield* Effect.forkChild(Fiber.interrupt(running));
    yield* Effect.sleep("50 millis");
    expect(events).toEqual(["sign in started"]);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(stopping);

    expect(events).toEqual(["sign in started", "signed in", "signed out"]);
    expect(model.doStreamCalls).toHaveLength(0);
    expect(services.convexCalls.at(-1)).toMatchObject({ name: "threads:markRunFinishedFromAgent", args: { outcome: "cancelled" } });
  }));

  it.live.each([
    { github: "is not connected", signIn: Effect.succeed(undefined) },
    { github: "sign-in fails", signIn: Effect.fail(new Error("Could not sign the sandbox in to GitHub.")) },
  ])("runs the turn without a GitHub login when GitHub $github", ({ signIn }) => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    const model = scriptedModel({ text: "Done." });
    scripted.model = model;
    github.signIn = signIn;

    expect(yield* streamAgentTurn(payload(), "run-1").pipe(Effect.provide(turnServices(session, earlier).layer))).toEqual({ status: "finished" });

    expect(promptText(model, 0)).toContain("git push and gh cannot authenticate");
  }));

  it.live("connects to the machine a second time when the connection it shares with the sign-in fails", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel({ text: "Done." });
    let connects = 0;
    const flaky = Layer.mock(Sandboxes)({
      session: () => Effect.suspend(() => {
        connects += 1;
        return connects === 1
          ? Effect.fail(new SandboxError({ reason: new SandboxProviderFailure({ message: "Boat is unavailable" }) }))
          : Effect.succeed(session);
      }),
    });

    expect(yield* streamAgentTurn(payload(), "run-1").pipe(Effect.provide(Layer.merge(turnServices(session, earlier).layer, flaky)))).toEqual({ status: "finished" });

    expect(connects).toBe(2);
  }));

  it.live.each([
    { mark: "never arrives", answer: Effect.never },
    { mark: "is refused", answer: Effect.fail(new AgentConvexError({ message: "Convex is down" })) },
  ])("answers when the note that the machine is awake $mark", ({ answer }) => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel({ text: "Done." });
    const { layer } = turnServices(session, earlier);
    const convex = yield* AgentConvex.pipe(Effect.provide(layer));
    const unmarked = Layer.succeed(AgentConvex, AgentConvex.of({
      action: (ref, args) => getFunctionName(ref) === "threads:markSandboxAwakeFromAgent" ? answer : convex.action(ref, args),
    }));

    expect(yield* streamAgentTurn(payload(), "run-1").pipe(Effect.provide(Layer.merge(layer, unmarked)), Effect.timeout("5 seconds")))
      .toEqual({ status: "finished" });
  }));

  it.live("checks a Pilot's base branch only after the sign-in and before anything else uses its machine", () => Effect.gen(function* () {
    const events: string[] = [];
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel({ text: "Done." });
    const { layer } = turnServices(session, earlier);
    const connecting = Layer.mock(Sandboxes)({ session: () => Effect.sync(() => {
      events.push("machine opened");
      return session;
    }) });
    github.signIn = Effect.as(Effect.andThen(Effect.sleep("50 millis"), Effect.sync(() => events.push("signed in"))), "octocat");
    pilotBase.note = Effect.sync(() => {
      events.push("base checked");
      return "origin/main was fetched just now.";
    });
    const turn = payload();
    const pilot = { ...turn, options: { ...turn.options, pilot: { role: "pilot", threadId: "thread-1", name: "Mobile" } } } as AgentTaskPayload;

    yield* streamAgentTurn(pilot, "run-1").pipe(Effect.provide(Layer.merge(layer, connecting)));

    expect(events).toEqual(["signed in", "base checked", "machine opened"]);
  }));

  it.live("saves what the turn did and records the provider's error when the model call fails", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel(
      { tool: "bash", id: "call-1", input: { command: "pnpm test" } },
      { error: new Error("Your credit balance is too low.") },
    );
    const services = turnServices(session, earlier);

    yield* settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer));

    expect(services.savedParts().map((part) => part.type)).toEqual(["step-start", "tool-bash"]);
    expect(services.chunks()).not.toContain("error");
    expect(services.chunks().at(-1)).toBe("finish");
    const issue = services.convexCalls.find((call) => call.name === "threads:recordAgentRunIssueFromAgent");
    expect(issue?.args.issue).toMatchObject({ runId: "run-1", message: "Your credit balance is too low." });
    expect(services.convexNames()).not.toContain("threads:markRunFinishedFromAgent");
  }));

  it.live("moves the turn to a new worker at a step boundary when its time is up", () => Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    let ahead = 0;
    const now = () => clock.currentTimeMillisUnsafe() + ahead;
    const fastClock: Clock.Clock = Object.assign(Object.create(clock), { currentTimeMillisUnsafe: now, currentTimeMillis: Effect.sync(now) });
    const session = yield* Effect.promise(() => machine(() => {
      ahead = Duration.toMillis("46 minutes");
    }));
    const model = scriptedModel({ tool: "bash", id: "call-1", input: { command: "pnpm test" } }, { text: "never asked" });
    scripted.model = model;
    const services = turnServices(session, earlier, { "threads:handOverRunFromAgent": true });

    yield* settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer), Effect.provideService(Clock.Clock, fastClock));

    expect(model.doStreamCalls).toHaveLength(1);
    expect(services.savedParts().at(-1)).toMatchObject({ type: "tool-bash", state: "output-available" });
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
    const session = yield* Effect.promise(() => machine());
    const model = scriptedModel({ text: "Done." });
    scripted.model = model;
    const saved = [
      { type: "step-start" },
      { type: "tool-write", toolCallId: "call-1", state: "output-available", input: { path: "notes.txt", content: "remember\n" }, output: { ok: true, text: "File written." } },
      { type: "step-start" },
      { type: "tool-bash", toolCallId: "call-2", state: "input-available", input: { command: "pnpm test" } },
    ];
    const rows = [...earlier.slice(0, 3), stored("message-1", "assistant", saved, {
      usage: { inputTokens: 200, outputTokens: 40, cost: { total: 0.5 } },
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
    expect(services.writes).toEqual(["start", "pipe", "finish"]);
    expect(services.chunks()).toEqual([
      "start",
      "start-step", "tool-input-available", "tool-output-available", "finish-step",
      "start-step", "tool-input-available", "tool-output-error", "finish-step",
      "start-step", "text-start", "text-delta", "text-end", "finish-step",
      "finish",
    ]);

    const final = services.saves().at(-1);
    expect(services.savedParts().map((part) => [part.type, part.state])).toEqual([
      ["step-start", undefined],
      ["tool-write", "output-available"],
      ["step-start", undefined],
      ["tool-bash", "output-error"],
      ["step-start", undefined],
      ["text", "done"],
    ]);
    expect(final?.metadata).toMatchObject({ usage: { inputTokens: 300, outputTokens: 60, cost: { total: expect.closeTo(0.50164, 8) } } });
    expect(final?.metrics).toEqual([expect.objectContaining({ role: "builder", modelCalls: 3 })]);
    expect(services.convexCalls.at(-1)).toMatchObject({ name: "threads:markRunFinishedFromAgent", args: { outcome: "succeeded" } });
  }));

  it.live("leaves a turn unpriced when an earlier worker could not price its part", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel({ text: "Done." });
    const rows = [...earlier.slice(0, 3), stored("message-1", "assistant", [], { usage: { inputTokens: 200, outputTokens: 40 } })];
    const services = turnServices(session, rows, { "threads:handOverRunFromAgent": true });

    yield* settleAgentRun(payload().options, { runId: "run-2", attempt: 1 }, streamAgentTurn(payload({ from: "run-1", handovers: 1, recoveries: 0 }), "run-2"))
      .pipe(Effect.provide(services.layer));

    expect(services.saves().at(-1)?.metadata).toMatchObject({ usage: { inputTokens: 300 } });
    expect(services.saves().at(-1)?.metadata).not.toHaveProperty("usage.cost");
  }));

  it.live("saves what a stopped turn had done before it marks the run cancelled", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel({ tool: "bash", id: "call-1", input: { command: "pnpm test" } }, { hang: true });
    const services = turnServices(session, earlier);

    const running = yield* Effect.forkChild(
      settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer)),
    );
    yield* Effect.sleep("20 millis").pipe(Effect.repeat({ until: () => services.chunks().includes("finish-step") }));
    yield* Fiber.interrupt(running);

    expect(services.savedParts().map((part) => [part.type, part.state])).toEqual([["step-start", undefined], ["tool-bash", "output-available"]]);
    const names = services.convexNames();
    expect(names.at(-1)).toBe("threads:markRunFinishedFromAgent");
    expect(names.lastIndexOf("messages:patchAssistantFromAgent")).toBe(names.length - 2);
    expect(services.saves().at(-1)?.metadata).toMatchObject({ usage: { inputTokens: 100, cost: { total: expect.closeTo(0.00164, 8) } }, contextUsage: { totalTokens: 120 }, run: { startedAt: 1_000, durationSeconds: expect.any(Number) } });
    expect(services.convexCalls.at(-1)?.args).toMatchObject({ outcome: "cancelled" });
  }));

  it.live("saves the Drive files a stopped turn wrote before it marks the run cancelled", () => Effect.gen(function* () {
    let driveListings = 0;
    const session = yield* Effect.promise(() => machine(() => undefined, (command) => {
      if (command.includes("--autopr-drive-hashes--")) {
        driveListings += 1;
        return driveListings === 1
          ? "{}\n--autopr-drive-hashes--\n"
          : `5\tpersonal/notes.md\n--autopr-drive-hashes--\n${"a".repeat(64)}  personal/notes.md\n`;
      }
      return undefined;
    }));
    scripted.model = scriptedModel({ tool: "bash", id: "call-1", input: { command: "pnpm test" } }, { hang: true });
    const services = turnServices(session, earlier, {
      "drive:agentMount": { usedBytes: 0, quotaBytes: 100, files: [] },
      "drive:agentPrepareUploads": { status: "ready", uploads: [] },
      "drive:agentCommit": { status: "saved", usedBytes: 0, conflicts: [], unstagedKeys: [], deletesApplied: false },
    });

    const running = yield* Effect.forkChild(
      settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer)),
    );
    yield* Effect.sleep("20 millis").pipe(Effect.repeat({ until: () => services.chunks().includes("finish-step") }));
    yield* Fiber.interrupt(running);

    expect(services.convexCalls.find((call) => call.name === "drive:agentPrepareUploads")?.args).toMatchObject({
      files: [{ scope: "personal", path: "notes.md", sizeBytes: 5 }],
      deletes: [],
    });
    const names = services.convexNames();
    expect(names).toContain("messages:patchAssistantFromAgent");
    expect(names).toContain("drive:agentCommit");
    expect(names.at(-1)).toBe("threads:markRunFinishedFromAgent");
    expect(services.convexCalls.at(-1)?.args).toMatchObject({ outcome: "cancelled" });
  }));

  it.live("does nothing when a newer prompt took the thread before this worker started", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    const model = scriptedModel({ text: "never asked" });
    scripted.model = model;
    const services = turnServices(session, earlier, { "threads:markTaskTurnStartedFromAgent": false });

    yield* settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer));

    expect(model.doStreamCalls).toHaveLength(0);
    expect(services.convexNames()).toEqual(["threads:markTaskTurnStartedFromAgent"]);
    expect(services.chunks()).toEqual(["start"]);
  }));

  it.live("reports a rejected start and closes the stream before opening the workspace", () => Effect.gen(function* () {
    const turn = payload();
    const rejected = new AgentConvexError({ message: "Git is using the workspace" });
    const services = runServices((name) =>
      name === "threads:markTaskTurnStartedFromAgent" ? Effect.fail(rejected) : settled()(name, {}));
    const result = yield* Effect.flip(settleAgentRun(turn.options, run, streamAgentTurn(turn, run.runId))).pipe(
      Effect.provide(Layer.mergeAll(services.layer, Layer.mock(Sandboxes)({}), fakeWorkOSLayer)),
    );
    expect(result).toBe(rejected);
    expect(services.convexNames()).toEqual(["threads:markTaskTurnStartedFromAgent", "threads:recordAgentRunIssueFromAgent"]);
    expect(services.chunks).toEqual(["start", "finish"]);
  }));

  it.live("fails the turn instead of answering without the conversation when the thread moved on", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    const model = scriptedModel({ text: "never asked" });
    scripted.model = model;
    const services = turnServices(session, earlier, { "messages:listThreadFromAgent": null });

    const exit = yield* Effect.exit(streamAgentTurn(payload(), "run-1").pipe(Effect.provide(services.layer)));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(model.doStreamCalls).toHaveLength(0);
  }));

  it.live("retries loading a resumed turn's conversation, and never writes over the saved reply when it cannot be read", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    const rows = [...earlier.slice(0, 3), stored("message-1", "assistant", [{ type: "text", text: "Half of the answer", state: "done" }])];
    const resume = (failedLoads: number) => {
      const services = turnServices(session, rows, { "threads:handOverRunFromAgent": true }, failedLoads);
      return Effect.map(Effect.exit(settleAgentRun(
        payload().options,
        { runId: "run-2", attempt: 1 },
        streamAgentTurn(payload({ from: "run-1", handovers: 1, recoveries: 0 }), "run-2"),
      ).pipe(Effect.provide(services.layer))), (exit) => ({ services, exit }));
    };

    scripted.model = scriptedModel({ text: " and the rest." });
    const recovered = yield* resume(1);
    expect(Exit.isSuccess(recovered.exit)).toBe(true);
    expect(JSON.stringify(recovered.services.savedParts())).toContain("Half of the answer");

    const model = scriptedModel({ text: "never asked" });
    scripted.model = model;
    const lost = yield* resume(Infinity);
    expect(Exit.isFailure(lost.exit)).toBe(true);
    expect(model.doStreamCalls).toHaveLength(0);
    expect(lost.services.saves()).toEqual([]);
    expect(lost.services.convexCalls.at(-1)).toMatchObject({
      name: "threads:recordAgentRunIssueFromAgent",
      args: { issue: { message: expect.stringContaining("Everything already saved is kept") } },
    });
  }), 15_000);

  it.live("does nothing on a replacement worker when the turn was stopped before it could take over", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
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
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel({ tool: "bash", id: "call-1", input: { command: "pnpm test" } });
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

  it.live("defers large machine tool outputs on the live stream while saving and prompting with the full text", () => Effect.gen(function* () {
    const longOutput = Array.from({ length: 300 }, (_, index) => `test line ${index + 1}: passed`).join("\n");
    const session = yield* Effect.promise(() => memorySession({
      handlers: {
        mkdir: () => 0,
        pnpm: ({ stdout }) => {
          stdout(`${longOutput}\n`);
          return 0;
        },
      },
      scripts: (command) => {
        if (command.includes("autopr-setup")) return "none\n";
        if (command.includes("AGENTS.md")) return `${AGENTS_MD.length}\n${Buffer.from(AGENTS_MD).toString("base64")}\n-\n\n`;
        return command.includes("SKILL.md") || command.includes("commit-tree") ? "" : undefined;
      },
    }));
    const model = scriptedModel(
      { tool: "bash", id: "call-large", input: { command: "pnpm test" } },
      { text: "All tests passed." },
    );
    scripted.model = model;
    const services = turnServices(session, earlier);

    yield* settleAgentRun(payload().options, run, streamAgentTurn(payload(), "run-1")).pipe(Effect.provide(services.layer));

    const streamedTool = services.sent.find(
      (chunk): chunk is Extract<UIMessageChunk, { type: "tool-output-available" }> =>
        chunk.type === "tool-output-available" && chunk.toolCallId === "call-large",
    );
    expect(streamedTool?.output).toEqual({
      ok: true,
      text: expect.stringContaining("saved reply"),
      deferredContent: { threadId: "thread-1", messageId: "message-1", toolCallId: "call-large" },
    });

    const savedBash = services.savedParts().find((part) => part.type === "tool-bash") as { output?: { ok: boolean; text: string } } | undefined;
    expect(savedBash?.output).toEqual({ ok: true, text: longOutput });
    expect(promptText(model, 1)).toContain(JSON.stringify(longOutput).slice(1, -1));
  }));

  it.live("streams full tool output when an older Convex deployment cannot look it up", () => Effect.gen(function* () {
    const session = yield* Effect.promise(() => machine());
    scripted.model = scriptedModel({ text: "Finished after resume." });
    const output = { ok: true, text: "saved result".repeat(300) };
    const saved = [{ type: "tool-bash", state: "output-available", toolCallId: "old", input: { command: "ls" }, output }];
    const rows = [...earlier.slice(0, 3), stored("message-1", "assistant", saved)];
    const services = turnServices(session, rows, {
      "messages:listThreadFromAgent": { threadId: "thread-1", title: "Widget", older: false, messages: rows },
      "threads:handOverRunFromAgent": true,
    });
    yield* settleAgentRun(
      payload().options,
      { runId: "run-2", attempt: 1 },
      streamAgentTurn(payload({ from: "run-1", handovers: 1, recoveries: 0 }), "run-2"),
    ).pipe(Effect.provide(services.layer));
    expect(services.sent).toContainEqual(expect.objectContaining({ type: "tool-output-available", output }));
  }));

  it.live("defers large replayed machine tool outputs on handover while preserving full saved parts", () => Effect.gen(function* () {
    const longOutput = Array.from({ length: 300 }, (_, index) => `saved line ${index + 1}`).join("\n");
    const session = yield* Effect.promise(() => machine());
    const model = scriptedModel({ text: "Finished after resume." });
    scripted.model = model;
    const saved = [
      { type: "step-start" },
      { type: "tool-bash", toolCallId: "call-prev", state: "output-available", input: { command: "pnpm test" }, output: { ok: true, text: longOutput } },
    ];
    const rows = [...earlier.slice(0, 3), stored("message-1", "assistant", saved)];
    const services = turnServices(session, rows, { "threads:handOverRunFromAgent": true });

    yield* settleAgentRun(
      payload().options,
      { runId: "run-2", attempt: 1 },
      streamAgentTurn(payload({ from: "run-1", handovers: 1, recoveries: 0 }), "run-2"),
    ).pipe(Effect.provide(services.layer));

    const replayedTool = services.sent.find(
      (chunk): chunk is Extract<UIMessageChunk, { type: "tool-output-available" }> =>
        chunk.type === "tool-output-available" && chunk.toolCallId === "call-prev",
    );
    expect(replayedTool?.output).toEqual({
      ok: true,
      text: expect.stringContaining("saved reply"),
      deferredContent: { threadId: "thread-1", messageId: "message-1", toolCallId: "call-prev" },
    });

    const savedBash = services.savedParts().find((part) => part.type === "tool-bash") as { output?: { ok: boolean; text: string } } | undefined;
    expect(savedBash?.output).toEqual({ ok: true, text: longOutput });
    expect(promptText(model, 0)).toContain(JSON.stringify(longOutput).slice(1, -1));
  }));
});

describe("a turn whose worker died", () => {
  const definition = agentTask as unknown as {
    machine: string;
    retry: { maxAttempts: number; outOfMemory: { machine: string } };
    catchError: () => unknown;
    run: (payload: AgentTaskPayload, context: { ctx: unknown; signal: AbortSignal }) => Promise<unknown>;
  };
  const claim = "threads:handOverRunFromAgent";
  const start = "threads:markTaskTurnStartedFromAgent";
  const recordIssue = "threads:recordAgentRunIssueFromAgent";
  const finish = "threads:markRunFinishedFromAgent";
  const crewTurn = (resume?: AgentTaskPayload["resume"]): AgentTaskPayload => {
    const turn = payload(resume);
    return { ...turn, options: { ...turn.options, pilot: { role: "crew", threadId: "pilot-1", name: "Mobile" } } };
  };

  const retryAttempt = Effect.fnUntraced(function* (
    turn: AgentTaskPayload,
    answers: Record<string, unknown[] | undefined>,
    { attempt = 2, runId = "run-1" }: { attempt?: number; runId?: string } = {},
  ) {
    const model = scriptedModel({ text: "never asked" });
    scripted.model = model;
    const services = runServices((name) => {
      const answer = answers[name]?.shift();
      if (answer instanceof AgentConvexError || answer instanceof PersistenceGrantInvalid) return Effect.fail(answer);
      return answer === undefined ? settled(["parent-1"])(name, {}) : Effect.succeed(answer);
    });
    worker.layer = Layer.mergeAll(services.layer, Layer.mock(Sandboxes)({}), fakeWorkOSLayer);
    const exit = yield* Effect.exit(Effect.tryPromise(() => definition.run(turn, {
      ctx: { run: { id: runId }, attempt: { number: attempt } },
      signal: new AbortController().signal,
    })));
    expect(model.doStreamCalls).toHaveLength(0);
    expect(services.convexNames().filter((name) => ![claim, start, recordIssue, finish].includes(name))).toEqual([]);
    return { services, exit, issue: () => services.convexCalls.find((call) => call.name === recordIssue)?.args.issue };
  });

  it("lets Trigger.dev start another attempt after a crash or a kill for memory, and never after an ordinary failure", () => {
    expect(definition.retry.maxAttempts).toBeGreaterThan(1);
    expect(definition.retry.outOfMemory.machine).not.toBe(definition.machine);
    expect(definition.catchError()).toEqual({ skipRetrying: true });
  });

  it.live.each([
    { attempt: 2, turn: payload(), runId: "run-1", from: "run-1", recoveries: 1, handovers: 0 },
    { attempt: 3, turn: payload(), runId: "run-1", from: "run-1", recoveries: 1, handovers: 0 },
    { attempt: 2, turn: payload({ from: "run-1", handovers: 2, recoveries: 1 }), runId: "run-2", from: "run-1", recoveries: 2, handovers: 2 },
  ])("only moves the turn of $runId to a new worker on attempt $attempt", ({ attempt, turn, runId, from, recoveries, handovers }) => Effect.gen(function* () {
    const { services, exit } = yield* retryAttempt(turn, { [claim]: [true, true] }, { attempt, runId });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(triggered).toEqual([expect.objectContaining({
      id: "autopr-agent",
      payload: { ...turn, resume: { from: runId, handovers, recoveries } },
      options: expect.objectContaining({ idempotencyKey: `agent-handover:${runId}` }),
    })]);
    expect(services.convexCalls.map(({ name, args }) => [name, args.fromRunId, args.toRunId])).toEqual([
      [claim, from, runId],
      [claim, runId, "run-next"],
    ]);
    expect(services.chunks).toEqual([]);
    expect(wakes).toEqual([]);
  }));

  it.live("asks again when Convex does not answer the first time", () => Effect.gen(function* () {
    const { exit, issue } = yield* retryAttempt(payload(), { [claim]: [unreachable, true, true] });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(issue()).toBeUndefined();
    expect(triggered).toHaveLength(1);
  }));

  it.live.each([
    {
      ending: "its workers used up their recoveries",
      turn: crewTurn({ from: "run-0", handovers: 0, recoveries: 3 }),
      answers: { [claim]: [true] },
      refuses: false,
      message: "worker kept failing",
    },
    {
      ending: "the worker died before the turn started",
      turn: crewTurn(),
      answers: { [claim]: [false, true], [start]: [true] },
      refuses: false,
      message: "stopped before this turn could start",
    },
    {
      ending: "no new worker can be started",
      turn: crewTurn(),
      answers: { [claim]: [true] },
      refuses: true,
      message: "Trigger.dev is unavailable",
    },
  ])("ends the turn with an issue and tells the parent and the Pilot when $ending", ({ turn, answers, refuses, message }) => Effect.gen(function* () {
    triggerApi.refuses = refuses;
    const { services, exit, issue } = yield* retryAttempt(turn, answers);

    expect(Exit.isFailure(exit)).toBe(true);
    expect(issue()).toMatchObject({ runId: "run-1", attempt: 2, message: expect.stringContaining(message) });
    expect(services.convexNames().filter((name) => name === recordIssue || name === finish)).toEqual([recordIssue]);
    expect(services.chunks).toEqual(["finish"]);
    expect(triggered.map((run) => run.id)).toEqual(["autopr-subagent-wake"]);
    expect(wakes).toEqual([{ pilotThreadId: "pilot-1", authorId: "owner", organizationId: undefined }]);
  }));

  it.live("leaves a turn the user stopped stopped, without an issue", () => Effect.gen(function* () {
    const turn = payload();
    const pilot: AgentTaskPayload = { ...turn, options: { ...turn.options, pilot: { role: "pilot", threadId: "thread-1", name: "Mobile" } } };
    const { services, exit, issue } = yield* retryAttempt(pilot, {
      [claim]: [false, false],
      [start]: [true],
      [finish]: [{ autopilot: null, wake: [] }],
    });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(issue()).toBeUndefined();
    expect(services.convexCalls.at(-1)).toMatchObject({ name: finish, args: { runId: "run-1", outcome: "cancelled" } });
    expect(services.chunks).toEqual(["finish"]);
    expect(triggered).toEqual([]);
    expect(wakes).toEqual([]);
  }));

  it.live.each([
    { state: "another worker already runs it", answers: { [claim]: [false], [start]: [false] }, calls: [claim, start] },
    { state: "it had already ended", answers: { [claim]: [new PersistenceGrantInvalid()] }, calls: [claim] },
  ])("changes nothing when $state", ({ answers, calls }) => Effect.gen(function* () {
    const { services, exit } = yield* retryAttempt(crewTurn(), answers);

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(services.convexNames()).toEqual(calls);
    expect(services.chunks).toEqual([]);
    expect(triggered).toEqual([]);
    expect(wakes).toEqual([]);
  }));
});
