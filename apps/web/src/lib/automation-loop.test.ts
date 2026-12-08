import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({ services: undefined as unknown, server: undefined as unknown, startTurn: undefined as unknown }));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/server-runtime", async () => {
  const { Effect } = await import("effect");
  return { ServerRuntime: { runPromise: (effect: never, options?: { signal?: AbortSignal }) => Effect.runPromise(effect, options) } };
});
vi.mock("#/lib/autopilot-server", async () => {
  const { Effect } = await import("effect");
  return {
    asOwner: () => (effect: never) => Effect.provide(effect, fakes.services as never),
    asServer: (effect: never) => Effect.suspend(() => Effect.provide(fakes.server as never)(effect) as never),
  };
});
vi.mock("#/lib/agent-turn-start-server", () => ({
  startThreadAgentTurn: (...args: unknown[]) => (fakes.startTurn as (...args: unknown[]) => unknown)(...args),
}));
vi.mock("#/lib/pilot-server", () => ({ failureMessage: (error: unknown) => error instanceof Error ? error.message : String(error) }));
const machine = vi.hoisted(() => ({ prepared: 0 }));
vi.mock("#/lib/thread-machine-server", async () => {
  const { Effect } = await import("effect");
  return {
    prepareThreadMachine: () => Effect.sync(() => {
      machine.prepared += 1;
      return { sandbox: { sandboxId: "sandbox-1" }, workspace: { worktreePath: "/" } };
    }),
  };
});
vi.mock("#/lib/sandbox-github-signin-server", async () => {
  const { Effect } = await import("effect");
  return { holdGithubLogin: () => Effect.void, signInSandboxToGithub: () => Effect.void, signOutSandboxFromGithub: () => Effect.void };
});
vi.mock("@trigger.dev/sdk", () => ({
  schedules: { task: <T>(definition: T) => definition },
  task: <T>(definition: T) => ({
    ...definition,
    batchTrigger: async (items: Array<{ payload: unknown; options: unknown }>) => void triggered.push(...items),
  }),
}));
const triggered = vi.hoisted(() => [] as Array<{ payload: unknown; options: unknown }>);

import { Sandboxes } from "@autopr/agent/sandbox";
import { hostSession } from "@autopr/agent/testing";
import * as automations from "@autopr/backend/convex/automations";
import { MAX_AUTOMATION_FAILURES, MAX_AUTOMATION_PROMPTS_PER_DAY } from "@autopr/backend/convex/lib/automation";
import { fakeDb, handlerOf } from "@autopr/backend/convex/lib/fakeDb.test-helper";
import { AUTOPR_SERVER_ISSUER, AUTOPR_SERVER_SUBJECT } from "@autopr/backend/convex/lib/serverIdentity";
import { createTurn } from "@autopr/backend/convex/messages";
import * as projects from "@autopr/backend/convex/projects";
import * as threads from "@autopr/backend/convex/threads";
import { automationMessageOf } from "@autopr/shared/automation";
import { getFunctionName, type FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Effect, Layer, Option, Predicate, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { automationClockTask, automationTask } from "#/trigger/automation";

import { ApiError } from "./api-route-server";
import { type AutomationWake, makeAutomationPort } from "./automation-server";
import { ConvexCallError, ConvexServer } from "./convex-server";
import { GithubApi, GithubApiError } from "./github-api";
import { GithubAccount } from "./github-oauth-server";
import { WorkOSSession } from "./workos-session";

type Row = Record<string, unknown>;

const START = Date.UTC(2026, 11, 8, 9, 1);

const CI_WATCH = `
const { check_runs } = await tools.github({ path: "/commits/main/check-runs" });
const failed = check_runs.filter((run) => run.conclusion === "failure");
if (failed.length === 0 || state === failed[0].head_sha) return;
const logs = await tools.github({ path: "/actions/jobs/" + failed[0].id + "/logs" });
return { state: failed[0].head_sha, send: { prompt: "CI failed on main: " + failed[0].name + ". Fix it.\\n\\n" + logs } };
`;

function world() {
  const owned = { projectId: "p1", authorId: "owner" };
  const { db, rows } = fakeDb({
    projects: [{ ...owned, repoOwner: "acme", repoName: "app", repoFullName: "acme/app" }],
    threads: [{ ...owned, threadId: "t1", title: "Ship login", updatedAt: START }],
  });
  const registered: Record<string, unknown> = { "projects:get": projects.get, "threads:get": threads.get };
  for (const [name, definition] of Object.entries(automations)) registered[`automations:${name}`] = definition;
  const as = (identity: Row) => ({ db, auth: { getUserIdentity: async () => identity } });
  const ctx = as({ subject: "owner" });
  const convexFor = (context: unknown) => {
    const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Row) => Effect.tryPromise({
      try: async () => await handlerOf(registered[getFunctionName(ref)] as never)(context, args as never),
      catch: (cause) => ConvexCallError.fromCause(cause),
    });
    return Layer.succeed(ConvexServer, ConvexServer.of({ query: call, mutation: call, action: call } as never));
  };

  const github = { conclusion: "success", sha: "abc", beforeLogs: async () => {} };
  fakes.services = Layer.mergeAll(
    convexFor(ctx),
    Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("https://autopr.invalid"))),
    WorkOSSession.layerTest(Option.some({ user: { id: "owner" } as never, accessToken: Redacted.make(""), sessionId: "" })),
    Layer.mock(Sandboxes)({ session: () => Effect.promise(() => hostSession(process.cwd())) }),
    Layer.mock(GithubAccount)({ oauthToken: () => Effect.succeed(Redacted.make("token")) }),
    Layer.mock(GithubApi)({
      repositoryResource: (_token, _owner, _repo, path) => {
        if (path.endsWith("/logs")) return Effect.as(Effect.promise(() => github.beforeLogs()), "expected 2, got 3");
        return path.startsWith("/commits/main/")
          ? Effect.succeed({ check_runs: [{ id: 7, name: "test", conclusion: github.conclusion, head_sha: github.sha }] })
          : Effect.fail(new GithubApiError({ status: 404, message: "Not Found" }));
      },
    }),
  );
  fakes.server = convexFor(as({ subject: AUTOPR_SERVER_SUBJECT, issuer: AUTOPR_SERVER_ISSUER }));

  let turns = 0;
  fakes.startTurn = ({ threadId, projectId }: { threadId: string; projectId: string }, input: { message: { id: string; parts: unknown[]; metadata?: unknown } }) =>
    Effect.tryPromise({
      try: async () => {
        turns += 1;
        await handlerOf(createTurn)(ctx, {
          projectId,
          threadId,
          userMessage: { messageId: input.message.id, parts: input.message.parts, metadata: input.message.metadata },
          assistantMessageId: `assistant-${turns}`,
        });
        await handlerOf(threads.markRunStarted)(ctx, { threadId, runId: `run-${turns}`, assistantMessageId: `assistant-${turns}` });
      },
      catch: (cause) => cause instanceof ConvexError && Predicate.hasProperty(cause.data, "code") && Predicate.isString(cause.data.code)
        ? new ApiError({ status: 409, code: cause.data.code, message: cause.data.code })
        : cause,
    });

  const port = makeAutomationPort({ authorId: "owner" }, { projectId: "p1", threadId: "t1" });
  const claim = async (minutes: number) => {
    vi.setSystemTime(Date.now() + minutes * 60_000);
    await (automationClockTask as unknown as { run: (payload: unknown, options: object) => Promise<void> }).run({}, {});
  };
  const tick = async (minutes: number) => {
    await claim(minutes);
    const due = triggered.splice(0);
    for (const { payload } of due) {
      await (automationTask as unknown as { run: (payload: AutomationWake, options: object) => Promise<unknown> }).run(payload as AutomationWake, {});
    }
    return due.length;
  };
  return {
    ctx,
    github,
    port,
    claim,
    tick,
    automation: () => rows("automations")[0]!,
    thread: () => rows("threads")[0]!,
    patchThread: (value: Row) => db.patch(String(rows("threads")[0]!._id), value),
    prompts: () => rows("messages").filter((message) => message.role === "user")
      .map((message) => (message.parts as Array<{ text: string }>)[0]!.text),
    messages: () => rows("messages"),
    finishTurn: () => handlerOf(threads.markRunFinished)(ctx, { threadId: "t1", runId: `run-${turns}` }),
    create: (code = CI_WATCH, trigger: { at?: string; every?: string; cron?: string; expires?: string } = { every: "5 minutes" }) =>
      Effect.runPromise(port.create({ name: "CI watch", code, ...trigger })),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  machine.prepared = 0;
  vi.stubEnv("AUTOPR_SERVER_JWT_PRIVATE_KEY", "key");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("automations, end to end over the real Convex functions and the real Code Mode sandbox", () => {
  it("spends no turn while CI is green, sends one prompt with the logs when it breaks, and does not repeat itself", async () => {
    const { github, tick, create, prompts, automation, finishTurn, messages } = world();
    expect(await create()).toContain("It runs next at 2026-12-08 09:06 UTC");

    expect(await tick(4)).toBe(0);
    expect(await tick(1)).toBe(1);
    expect(await tick(1)).toBe(0);
    expect(await tick(4)).toBe(1);
    expect(prompts()).toEqual([]);
    expect(automation()).toMatchObject({ runCount: 2, runs: [{ outcome: "quiet" }, { outcome: "quiet" }] });

    github.conclusion = "failure";
    await tick(5);
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]).toContain("CI failed on main: test. Fix it.\n\nexpected 2, got 3");
    expect(automationMessageOf(messages()[0]!.metadata)).toEqual({ name: "CI watch" });
    expect(automation()).toMatchObject({ state: '"abc"', runs: [{ outcome: "prompted" }, {}, {}] });

    await finishTurn();
    await tick(5);
    expect(prompts()).toHaveLength(1);
    github.sha = "def";
    await tick(5);
    expect(prompts()).toHaveLength(2);
    expect(machine.prepared).toBe(0);
  });

  it("keeps a prompt for a busy thread and delivers it once the thread is free, without running the code again", async () => {
    const { github, tick, create, prompts, automation, patchThread } = world();
    await create(CI_WATCH, { every: "1 hour" });
    github.conclusion = "failure";
    await patchThread({ currentRunId: "run-user", isLive: true });
    await tick(60);
    expect(automation()).toMatchObject({ state: '"abc"', pending: { done: false }, runs: [] });
    for (let minute = 0; minute <= MAX_AUTOMATION_PROMPTS_PER_DAY; minute += 1) await tick(1);
    expect(prompts()).toEqual([]);

    github.conclusion = "success";
    await patchThread({ currentRunId: undefined, isLive: false });
    await tick(1);
    expect(prompts()).toHaveLength(1);
    expect(automation()).toMatchObject({ pending: undefined, runs: [{ outcome: "prompted" }], nextRunAt: START + 2 * 3_600_000 });
  });

  it("delivers a saved prompt as soon as a paused automation resumes", async () => {
    const { ctx, tick, create, prompts, automation, patchThread } = world();
    await create('return { send: { prompt: "Weekly report." } }', { every: "1 week" });
    await patchThread({ currentRunId: "run-user", isLive: true });
    await tick(7 * 24 * 60);
    const automationId = String(automation().automationId);
    await handlerOf(automations.setActive)(ctx, { automationId, active: false });
    await patchThread({ currentRunId: undefined, isLive: false });
    expect(await tick(1)).toBe(0);
    await handlerOf(automations.setActive)(ctx, { automationId, active: true });
    await tick(1);
    expect(prompts()).toHaveLength(1);
    expect(automation().nextRunAt).toBe(START + 14 * 86_400_000);
  });

  it("never sends a saved prompt after the automation expired", async () => {
    const { tick, create, prompts, automation, patchThread } = world();
    await create('return { send: { prompt: "Still failing." } }', { every: "5 minutes", expires: "in 12 minutes" });
    await patchThread({ currentRunId: "run-user", isLive: true });
    await tick(5);
    expect(automation()).toMatchObject({ pending: { prompt: "Still failing." } });
    await patchThread({ currentRunId: undefined, isLive: false });
    expect(await tick(10)).toBe(0);
    expect(prompts()).toEqual([]);
    expect(automation()).toMatchObject({ status: "done", pending: undefined, nextRunAt: undefined });
  });

  it("drops wakes that queued up behind a slow delivery instead of running the code early", async () => {
    const { github, claim, tick, create, prompts, automation, patchThread } = world();
    await create(CI_WATCH, { every: "1 hour" });
    github.conclusion = "failure";
    await patchThread({ currentRunId: "run-user", isLive: true });
    await tick(60);
    await patchThread({ currentRunId: undefined, isLive: false });
    await claim(1);
    expect(await tick(1)).toBe(2);
    expect(prompts()).toHaveLength(1);
    expect(automation().runCount).toBe(1);
  });

  it("still runs a one-time automation whose thread was archived when it came due", async () => {
    const { tick, create, patchThread, prompts, automation } = world();
    await create('return { send: { prompt: "Check the deploy." } }', { at: "in 20 minutes" });
    await patchThread({ settledOverride: "settled" });
    await tick(20);
    await patchThread({ settledOverride: undefined });
    await tick(60);
    expect(prompts()).toHaveLength(1);
    expect(automation().status).toBe("done");
  });

  it("runs the agent's own tools on the thread's machine, with state, now and runs in scope", async () => {
    const { tick, create, prompts, automation, finishTurn } = world();
    await create('const { exitCode, output } = await tools.run({ command: "echo hi; exit 3" }); return { state: { runs }, send: { prompt: [exitCode, output, JSON.stringify(state), runs, now].join(" ") } }');
    await tick(5);
    expect(machine.prepared).toBe(1);
    expect(prompts()[0]).toContain(`3 hi null 0 ${START + 300_000}`);
    await finishTurn();
    await tick(5);
    expect(prompts()[1]).toContain('3 hi {"runs":0} 1');
    expect(automation().state).toBe('{"runs":1}');
  });

  it("runs once at a set time, and ends when its code is done or it expires", async () => {
    const once = world();
    await once.create('return { send: { prompt: "Check the deploy." } }', { at: "in 20 minutes" });
    expect(await once.tick(19)).toBe(0);
    await once.tick(1);
    expect(once.prompts()[0]).toContain("Check the deploy.");
    expect(once.automation()).toMatchObject({ status: "done", nextRunAt: undefined });

    const merged = world();
    await merged.create('return { done: true, send: { prompt: "The pull request merged." } }');
    await merged.patchThread({ currentRunId: "run-user", isLive: true });
    await merged.tick(5);
    expect(merged.automation()).toMatchObject({ status: "active", pending: { done: true } });
    await merged.patchThread({ currentRunId: undefined, isLive: false });
    await merged.tick(1);
    expect(merged.prompts()).toHaveLength(1);
    expect(merged.automation().status).toBe("done");

    const expiring = world();
    await expiring.create("return", { every: "5 minutes", expires: "in 12 minutes" });
    expect(await expiring.tick(5) + await expiring.tick(5) + await expiring.tick(5)).toBe(2);
    expect(expiring.automation().status).toBe("done");
  });

  it("does not count as the user: an automation prompt leaves the Pilot's turn budget alone", async () => {
    const { tick, create, patchThread, thread, prompts } = world();
    await patchThread({ pilot: { face: "plane", automaticTurns: 7 } });
    await create('return { send: { prompt: "Review the crew." } }');
    await tick(5);
    expect(prompts()).toHaveLength(1);
    expect(thread().pilot).toMatchObject({ automaticTurns: 7 });
  });

  it("pauses itself when it keeps failing or sends too many prompts", async () => {
    const failing = world();
    await failing.create('console.log("looking"); await tools.github({ path: "/nope" })');
    for (let run = 0; run < MAX_AUTOMATION_FAILURES; run += 1) await failing.tick(5);
    expect(failing.automation()).toMatchObject({ status: "paused", nextRunAt: undefined, pausedReason: "It failed 5 times in a row." });
    expect((failing.automation().runs as Row[])[0]).toMatchObject({ outcome: "failed", detail: expect.stringContaining("GitHub answered 404"), log: "looking\n" });

    const wrong = world();
    await wrong.create('return "Fix CI."');
    await wrong.tick(5);
    expect((wrong.automation().runs as Row[])[0]).toMatchObject({ outcome: "failed", detail: expect.stringContaining("{ state?, done?, send?") });

    const chatty = world();
    await chatty.create('return { send: { prompt: "Again." } }');
    for (let run = 0; run <= MAX_AUTOMATION_PROMPTS_PER_DAY; run += 1) {
      await chatty.tick(5);
      await chatty.finishTurn();
    }
    expect(chatty.prompts()).toHaveLength(MAX_AUTOMATION_PROMPTS_PER_DAY);
    expect(chatty.automation()).toMatchObject({ status: "paused", pausedReason: "It sent 24 prompts within 24 hours." });
  });

  it("does not run in an archived thread or after the user pauses it, and runs at once when asked", async () => {
    const { ctx, tick, create, patchThread, automation, prompts } = world();
    await create('return { send: { prompt: "Hello." } }', { cron: "0 9 * * *" });
    const automationId = String(automation().automationId);
    await handlerOf(automations.runNow)(ctx, { automationId });
    await patchThread({ settledOverride: "settled" });
    await tick(1);
    expect(prompts()).toEqual([]);

    await patchThread({ settledOverride: undefined });
    await handlerOf(automations.setActive)(ctx, { automationId, active: false });
    await handlerOf(automations.runNow)(ctx, { automationId });
    expect(await tick(1)).toBe(0);

    await handlerOf(automations.setActive)(ctx, { automationId, active: true });
    await handlerOf(automations.runNow)(ctx, { automationId });
    await tick(1);
    expect(prompts()).toHaveLength(1);
  });

  it("does not unarchive a thread that was archived while the code ran", async () => {
    const { github, tick, create, patchThread, prompts, thread } = world();
    await create();
    github.conclusion = "failure";
    github.beforeLogs = () => patchThread({ settledOverride: "settled" });
    await tick(5);
    expect(prompts()).toEqual([]);
    expect(thread().settledOverride).toBe("settled");
  });

  it("lets the agent create, list, pause, resume and delete automations in its project only", async () => {
    const { port, create, automation, tick } = world();
    const call = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
    await expect(create("return {")).rejects.toThrow("SyntaxError");
    await expect(create("return", { every: "often" })).rejects.toThrow("not a duration");
    expect(await call(port.list())).toContain("no automations");

    await create();
    const id = String(automation().automationId);
    expect(await call(port.list())).toContain(`## CI watch (${id})\nEvery 5 minutes in this thread`);
    expect(await call(port.pause({ id }))).toBe('Paused "CI watch".');
    expect(await tick(5)).toBe(0);
    expect(await call(port.resume({ id }))).toContain("It runs next at 2026-12-08 09:11 UTC");

    const elsewhere = makeAutomationPort({ authorId: "owner" }, { projectId: "p2", threadId: "t9" });
    await expect(call(elsewhere.remove({ id }))).rejects.toThrow("does not exist");
    expect(await call(port.remove({ id }))).toBe('Deleted "CI watch".');
  });
});
