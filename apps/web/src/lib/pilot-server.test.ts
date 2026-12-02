import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({
  convex: undefined as unknown,
  startTurn: undefined as unknown,
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/server-runtime", async () => {
  const { Effect } = await import("effect");
  return { ServerRuntime: { runPromise: (effect: never, options?: { signal?: AbortSignal }) => Effect.runPromise(effect, options) } };
});
const machine = vi.hoisted(() => ({ woken: [] as string[], pings: 0 }));
vi.mock("#/lib/autopilot-server", async () => {
  const { Effect, Layer } = await import("effect");
  const { Sandboxes } = await import("@autopr/agent/sandbox");
  const { ConvexServer } = await import("#/lib/convex-server");
  const sandboxes = Layer.mock(Sandboxes)({
    connect: ({ sandboxId }) => Effect.sync(() => {
      machine.woken.push(String(sandboxId));
      return { sandbox: { id: sandboxId, keepAlive: Effect.sync(() => { machine.pings += 1; }) }, sdk: {} } as never;
    }),
  });
  return {
    asOwner: () => (effect: never) => Effect.provide(Effect.provideService(effect, ConvexServer, fakes.convex as never), sandboxes),
  };
});
vi.mock("#/lib/agent-turn-start-server", () => ({
  startThreadAgentTurn: (...args: unknown[]) => (fakes.startTurn as (...args: unknown[]) => unknown)(...args),
}));
const retries = vi.hoisted(() => Object.assign([] as unknown[], { unavailable: false }));
vi.mock("#/lib/pilot-trigger", () => ({
  triggerPilotWake: async (wake: unknown) => {
    if (retries.unavailable) throw new Error("Trigger.dev is unavailable.");
    retries.push(wake);
  },
}));
vi.mock("#/lib/thread-git-workflow-server", () => ({ runThreadGitWorkflow: vi.fn() }));
vi.mock("#/lib/thread-machine-server", () => ({ latestBaseNote: vi.fn() }));
vi.mock("#/lib/sandbox-git-server", () => ({ openSandboxRepo: vi.fn() }));

import { describe, expect, it } from "@effect/vitest";

vi.stubGlobal("fetch", vi.fn(async () => Response.json({
  "claude-code": { default: "sonnet", models: [{ id: "opus-5-5", label: "Opus 5.5", credentialIds: ["anthropic-api-key"] }] },
  codex: { models: [] },
})));
import { getFunctionName, type FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Cause, Effect, Exit, Fiber } from "effect";
import { beforeEach } from "vite-plus/test";

import { ApiError } from "./api-route-server";
import { makeCrewPort, pilotBaseNote, runPilotWake } from "./pilot-server";
import { ConvexCallError } from "./convex-server";
import { WorkOSError } from "./workos-client";
import { openSandboxRepo } from "./sandbox-git-server";
import { runThreadGitWorkflow } from "./thread-git-workflow-server";
import { latestBaseNote } from "./thread-machine-server";

type Call = { name: string; args: Record<string, unknown> };
type Turn = { params: { projectId: string; threadId: string }; message: { parts: Array<{ text: string }>; metadata: unknown } };

const summary = (threadId: string, title: string, status = "idle") =>
  ({ threadId, title, status, updatedAt: 1, branch: `autopr/${threadId}`, pullRequest: undefined });

function harness(answers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: Call[] = [];
  const turns: Turn[] = [];
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const name = getFunctionName(ref);
    calls.push({ name, args });
    const answer = answers[name];
    if (!answer) return Effect.die(new Error(`Unexpected Convex call ${name}`));
    return Effect.try({ try: () => answer(args), catch: (cause) => ConvexCallError.fromCause(cause) });
  });
  fakes.convex = { query: call, mutation: call, action: call };
  fakes.startTurn = (_request: Request, params: Turn["params"], input: { message: Turn["message"] }) => Effect.sync(() => {
    events.push(`turn ${params.threadId}`);
    turns.push({ params, message: input.message });
    return { runId: "run-1", assistantMessageId: "assistant-1" };
  });
  return { calls, turns, names: () => calls.map((entry) => entry.name) };
}

const runWake = (retry?: number) =>
  runPilotWake({ pilotThreadId: "pilot-1", authorId: "owner", ...(retry ? { retry } : {}) }) as Effect.Effect<void, unknown>;
const pilot = { projectId: "project-1", threadId: "pilot-1", name: "Mobile" };
const events: string[] = [];
const port = (driveSaved = true) => makeCrewPort({ authorId: "owner" }, pilot, Effect.sync(() => {
  events.push("drive saved");
  return driveSaved;
}));

beforeEach(() => {
  fakes.convex = undefined;
  fakes.startTurn = undefined;
  events.length = 0;
  machine.woken.length = 0;
  machine.pings = 0;
  retries.length = 0;
  retries.unavailable = false;
});

describe("runPilotWake", () => {
  const ready = () => ({
    status: "ready",
    pilot: { projectId: "project-1", name: "Mobile" },
    reports: [{ ...summary("crew-1", "Fix login"), reportedAt: 10 }, { ...summary("crew-2", "Add push"), reportedAt: 20 }],
  });

  it.effect("sends the Pilot one message for all waiting reports, then marks them delivered", () => Effect.gen(function* () {
    const { turns, calls } = harness({
      "pilots:pendingReports": ready,
      "messages:listByThreadHydrated": ({ threadId }) => threadId === "crew-1"
        ? [
          { role: "assistant", createdAt: 5, parts: [{ type: "text", text: "Redirect fixed." }] },
          { role: "user", createdAt: 15, parts: [{ type: "text", text: "One more thing" }] },
          { role: "assistant", createdAt: 15, parts: [{ type: "text", text: "Half an answer to the next turn" }] },
        ]
        : [],
    });
    yield* runWake();

    expect(turns).toHaveLength(1);
    expect(turns[0]!.params).toEqual({ projectId: "project-1", threadId: "pilot-1" });
    expect(turns[0]!.message.metadata).toEqual({
      pilot: {
        kind: "crew_report",
        name: "Mobile",
        reports: [
          { threadId: "crew-1", title: "Fix login", status: "idle", reportedAt: 10 },
          { threadId: "crew-2", title: "Add push", status: "idle", reportedAt: 20 },
        ],
      },
    });
    expect(turns[0]!.message.parts[0]!.text).toContain("Crew report: 2 crew threads finished a turn.");
    expect(turns[0]!.message.parts[0]!.text).toContain("Redirect fixed.");
    expect(turns[0]!.message.parts[0]!.text).toContain("already started another turn");
    expect(turns[0]!.message.parts[0]!.text).not.toContain("Half an answer");
    expect(calls.map((call) => call.name)).toEqual([
      "pilots:pendingReports",
      "messages:listByThreadHydrated",
      "messages:listByThreadHydrated",
    ]);
  }));

  it.effect("stays quiet when the Pilot is working or no longer takes reports", () => Effect.gen(function* () {
    for (const code of ["AGENT_RUN_ACTIVE", "PILOT_WAKE_STALE"]) {
      const { names } = harness({ "pilots:pendingReports": ready, "messages:listByThreadHydrated": () => [] });
      fakes.startTurn = () => Effect.fail(new ApiError({ status: 409, code, message: code }));
      yield* runWake();
      expect(names()).not.toContain("threads:recordAgentRunIssue");
    }
  }));

  it.effect("puts the reports back and tries again when the Pilot's turn fails to launch, then shows the failure", () => Effect.gen(function* () {
    const answers = {
      "pilots:pendingReports": ready,
      "messages:listByThreadHydrated": () => [],
      "pilots:restoreReports": () => null,
      "threads:recordAgentRunIssue": () => null,
    };
    const failed = () => Effect.fail(new ApiError({ status: 502, code: "TRIGGER_FAILED", message: "Trigger.dev is unavailable." }));
    const restored = {
      pilotThreadId: "pilot-1",
      messageId: expect.any(String),
      reports: [{ threadId: "crew-1", reportedAt: 10 }, { threadId: "crew-2", reportedAt: 20 }],
    };

    const first = harness(answers);
    fakes.startTurn = failed;
    yield* runWake();
    expect(first.calls.at(-1)).toEqual({ name: "pilots:restoreReports", args: restored });
    expect([...retries]).toEqual([{ pilotThreadId: "pilot-1", authorId: "owner", retry: 1 }]);

    const last = harness(answers);
    fakes.startTurn = failed;
    yield* runWake(2);
    expect(retries).toHaveLength(1);
    expect(last.calls.map((call) => call.name).slice(-2)).toEqual(["pilots:restoreReports", "threads:recordAgentRunIssue"]);
    expect(last.calls.at(-1)).toMatchObject({
      args: { threadId: "pilot-1", issue: { message: expect.stringContaining("Trigger.dev is unavailable.") } },
    });
  }));

  it.live("shows the failure at once when the next wake cannot be scheduled either", () => Effect.gen(function* () {
    const { calls } = harness({
      "pilots:pendingReports": ready,
      "messages:listByThreadHydrated": () => [],
      "pilots:restoreReports": () => null,
      "threads:recordAgentRunIssue": () => null,
    });
    fakes.startTurn = () => Effect.fail(new ApiError({ status: 502, code: "TRIGGER_FAILED", message: "Trigger.dev is unavailable." }));
    retries.unavailable = true;
    yield* runWake();
    expect(calls.at(-1)?.name).toBe("threads:recordAgentRunIssue");
  }), 15_000);

  it.effect("does nothing for a paused Pilot or when no report is waiting", () => Effect.gen(function* () {
    for (const pending of [{ status: "paused" }, { ...ready(), reports: [] }]) {
      const { turns, names } = harness({ "pilots:pendingReports": () => pending });
      yield* runWake();
      expect(turns).toEqual([]);
      expect(names()).toEqual(["pilots:pendingReports"]);
    }
  }));
});

describe("pilotBaseNote", () => {
  it.effect("checks the Pilot's base branch as its owner, and a broken check says nothing instead of stopping the turn", () => Effect.gen(function* () {
    harness({});
    vi.mocked(latestBaseNote).mockReturnValue(Effect.succeed("origin/main has 2 commits that this checkout does not.") as never);
    expect(yield* pilotBaseNote({ authorId: "owner" }, pilot)).toBe("origin/main has 2 commits that this checkout does not.");
    expect(latestBaseNote).toHaveBeenLastCalledWith(pilot);

    vi.mocked(latestBaseNote).mockReturnValue(Effect.die(new Error("boom")) as never);
    expect(yield* pilotBaseNote({ authorId: "owner" }, pilot)).toBeUndefined();
  }));

  it.effect("stops with the run when the run is cancelled during the check", () => Effect.gen(function* () {
    harness({});
    const check = { started: false, stopped: false };
    vi.mocked(latestBaseNote).mockReturnValue(Effect.suspend(() => {
      check.started = true;
      return Effect.onInterrupt(Effect.never, () => Effect.sync(() => { check.stopped = true; }));
    }) as never);
    const checking = yield* Effect.forkChild(pilotBaseNote({ authorId: "owner" }, pilot));
    yield* Effect.promise(() => vi.waitFor(() => expect(check.started).toBe(true)));
    yield* Fiber.interrupt(checking);
    const exit = yield* Fiber.await(checking);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    yield* Effect.promise(() => vi.waitFor(() => expect(check.stopped).toBe(true)));
  }));
});

describe("crew port", () => {
  it.effect("starts a crew thread and sends it the brief as the Pilot", () => Effect.gen(function* () {
    const { turns, calls } = harness({ "pilots:startCrewThread": () => "crew-9" });
    const result = yield* port().start({ title: "Fix login", prompt: "Fix the redirect.", model: "opus-5-5" });

    expect(calls[0]).toEqual({
      name: "pilots:startCrewThread",
      args: { pilotThreadId: "pilot-1", title: "Fix login", agentProvider: "claude-code", agentModel: "opus-5-5" },
    });
    expect(turns).toEqual([{
      params: { projectId: "project-1", threadId: "crew-9" },
      message: expect.objectContaining({
        parts: [{ type: "text", text: "Fix the redirect." }],
        metadata: { pilot: { kind: "from_pilot", name: "Mobile" } },
      }),
    }]);
    expect(result).toContain('Started crew thread crew-9 "Fix login"');
    expect(events).toEqual(["drive saved", "turn crew-9"]);
  }));

  it.effect("tells the Pilot when its Drive changes did not reach the crew thread", () => Effect.gen(function* () {
    harness({ "pilots:startCrewThread": () => "crew-9" });
    const result = yield* port(false).start({ title: "Fix login", prompt: "Fix the redirect." });
    expect(result).toContain("Started crew thread crew-9");
    expect(result).toContain("could not be saved");
  }));

  it.effect("rejects a model it cannot run before creating a thread", () => Effect.gen(function* () {
    const { names } = harness({});
    const error = yield* Effect.flip(port().start({ title: "Fix login", prompt: "Fix it.", model: "not-a-model" }));
    expect(error.message).toContain('"not-a-model" is not a model');
    expect(names()).toEqual([]);
  }));

  it.effect("tells the Pilot why it could not act as its owner", () => Effect.gen(function* () {
    const missingKey = Effect.fail(new WorkOSError({ message: "Set AUTOPR_SERVER_JWT_PRIVATE_KEY to run threads without a browser session." }));
    fakes.convex = { query: () => missingKey, mutation: () => missingKey, action: () => missingKey };
    const error = yield* Effect.flip(port().list({ includeProject: false }));
    expect(error.message).toBe("Set AUTOPR_SERVER_JWT_PRIVATE_KEY to run threads without a browser session.");
  }));

  it.effect("tells the Pilot the thread ID when the first turn does not start", () => Effect.gen(function* () {
    harness({ "pilots:startCrewThread": () => "crew-9" });
    fakes.startTurn = () => Effect.fail(new ApiError({ status: 409, code: "THREAD_MACHINE_NOT_READY", message: "Could not prepare this thread's machine." }));
    const result = yield* port().start({ title: "Fix login", prompt: "Fix it." });
    expect(result).toContain("Created crew thread crew-9");
    expect(result).toContain("Could not prepare this thread's machine.");
  }));

  it.effect("refuses to message a working thread or a thread outside the crew", () => Effect.gen(function* () {
    harness({ "pilots:crewMember": () => ({ projectId: "project-1", ...summary("crew-1", "Fix login", "working") }) });
    fakes.startTurn = () => Effect.fail(new ApiError({ status: 409, code: "AGENT_RUN_ACTIVE", message: "busy" }));
    const busy = yield* Effect.flip(port().message({ threadId: "crew-1", message: "Add a test." }));
    expect(busy.message).toBe('"Fix login" is still working. Wait for its crew report, then send the message.');

    const { turns } = harness({
      "pilots:crewMember": () => {
        throw new ConvexError({ code: "NOT_IN_CREW", message: "That thread is not in this Pilot's crew." });
      },
    });
    const outsider = yield* Effect.flip(port().message({ threadId: "other", message: "Hello" }));
    expect(outsider.message).toBe("That thread is not in this Pilot's crew.");
    expect(turns).toEqual([]);
  }));

  it.effect("archives a thread inside the crew or releases it to the user", () => Effect.gen(function* () {
    const answers = {
      "pilots:crewMember": () => ({ projectId: "project-1", ...summary("crew-1", "Fix login") }),
      "threads:setSettlement": () => null,
      "pilots:removeFromCrew": () => null,
    };
    const archived = harness(answers);
    expect(yield* port().release({ threadId: "crew-1", archive: true })).toContain("stays in your crew");
    expect(archived.calls.at(-1)).toEqual({ name: "threads:setSettlement", args: { threadId: "crew-1", settled: true } });

    const released = harness(answers);
    yield* port().release({ threadId: "crew-1", archive: false });
    expect(released.calls.at(-1)).toEqual({ name: "pilots:removeFromCrew", args: { threadId: "crew-1" } });
  }));

  it("wakes a sleeping crew machine, pings it for as long as shipping takes, then stops", async () => {
    const thread = {
      threadId: "crew-1", projectId: "project-1", title: "Fix login", sandboxId: "machine-9", worktreeStatus: "ready",
      baseBranch: "main", featureBranch: "autopr/fix-login", worktreePath: "/home/user/app", headSha: "abc",
    };
    const shipped: unknown[] = [];
    harness({
      "pilots:crewMember": () => ({ projectId: "project-1", ...summary("crew-1", "Fix login") }),
      "projects:get": () => ({ projectId: "project-1" }),
      "threads:get": () => shipped.length > 0
        ? { ...thread, pullRequestNumber: 12, pullRequestUrl: "https://github.com/acme/app/pull/12" }
        : thread,
      "threads:reserveThreadSandbox": () => null,
    });
    vi.mocked(openSandboxRepo).mockReturnValue(Effect.succeed({ git: () => Effect.succeed({ output: " M login.ts" }) }) as never);
    vi.mocked(runThreadGitWorkflow).mockImplementation((options) => Effect.sleep("65 seconds").pipe(Effect.map(() => {
      shipped.push(options.input);
      return Response.json({ status: "completed" });
    })) as never);

    vi.useFakeTimers();
    try {
      const shipping = Effect.runPromise(port().openPullRequest({ threadId: "crew-1", draft: true }));
      await vi.advanceTimersByTimeAsync(65_000);
      expect(await shipping).toBe('Pull request #12 for "Fix login" is open: https://github.com/acme/app/pull/12');
      expect(machine.woken).toEqual(["machine-9"]);
      expect(shipped).toEqual([expect.objectContaining({ action: "commit_push_create_pr", pullRequestDraft: true, requireIdle: true })]);
      expect(machine.pings).toBe(3);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(machine.pings).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect("does not open a pull request for a thread that is still working", () => Effect.gen(function* () {
    harness({ "pilots:crewMember": () => ({ projectId: "project-1", ...summary("crew-1", "Fix login", "working") }) });
    const error = yield* Effect.flip(port().openPullRequest({ threadId: "crew-1", draft: false }));
    expect(error.message).toContain("still working");
  }));
});
