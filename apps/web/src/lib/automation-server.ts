import "@tanstack/react-start/server-only";

import {
  AutomationError,
  type AutomationPort,
  type AutomationResult,
  checkCode,
  CodeError,
  type CodeOnlyTool,
  decodeAutomationResult,
  machineCodeTools,
  runCode,
} from "@autopr/agent/code-mode";
import { keepSandboxAwake, Sandboxes } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { type AutomationRun, MAX_AUTOMATION_STATE_LENGTH } from "@autopr/backend/convex/lib/automation";
import { automationMessageMetadata, automationPromptText, describeAutomationTrigger } from "@autopr/shared/automation";
import { Clock, Effect, Option, Predicate, Schema, Scope } from "effect";
import type { HttpServerRequest } from "effect/http";
import { nanoid } from "nanoid";

import { startThreadAgentTurn, type ThreadParams } from "#/lib/agent-turn-start-server";
import { ApiError, loadThread } from "#/lib/api-route-server";
import { asOwner, asServer } from "#/lib/autopilot-server";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi, GithubApiError } from "#/lib/github-api";
import { currentUserGithubToken } from "#/lib/github-oauth-server";
import { failureMessage } from "#/lib/pilot-server";
import { holdGithubLogin, signInSandboxToGithub, signOutSandboxFromGithub } from "#/lib/sandbox-github-signin-server";
import { ServerRuntime, type ServerServices } from "#/lib/server-runtime";
import { prepareThreadMachine } from "#/lib/thread-machine-server";

export interface AutomationWake {
  readonly automationId: string;
  readonly authorId: string;
  readonly revision: number;
}

type Owner = Pick<AutomationWake, "authorId">;
type Services = ServerServices | HttpServerRequest.HttpServerRequest;

const RUN_TIMEOUT_MS = 8 * 60_000;
const MAX_PROMPT_CHARS = 30_000;
const GITHUB_LOGIN_SYNC = "2 minutes";

const TURN_REFUSED_FOR_NOW = new Set(["AGENT_RUN_ACTIVE", "GIT_OPERATION_ACTIVE", "THREAD_MACHINE_DELETING", "THREAD_MACHINE_PREPARING"]);

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const automationFailure = (failure: unknown, fallback: string) =>
  failureMessage(failure, failure instanceof Error && failure.message ? failure.message : fallback);

const readGithub = Effect.fnUntraced(function* (thread: ThreadParams, input: unknown) {
  if (!Predicate.hasProperty(input, "path") || !Predicate.isString(input.path)) {
    return yield* new AutomationError({ message: 'github takes { path }, such as { path: "/pulls" }.' });
  }
  const [{ project }, token] = yield* Effect.all([loadThread(thread), currentUserGithubToken], { concurrency: "unbounded" });
  const { path } = input;
  return yield* GithubApi.use((github) => github.repositoryResource(token, project.repoOwner, project.repoName, path)).pipe(
    Effect.catchIf(
      (error) => error instanceof GithubApiError,
      (error) => Effect.fail(new AutomationError({ message: `GitHub answered ${error.status}: ${error.message}` })),
    ),
  );
});

export function githubCodeTool(owner: Owner, thread: ThreadParams): CodeOnlyTool {
  return {
    description: 'GET a GitHub REST path inside this project\'s repository, such as { path: "/commits/main/check-runs" } or { path: "/actions/jobs/123/logs" }. Returns the parsed JSON, or the end of a text response.',
    call: (input, signal) => ServerRuntime.runPromise(readGithub(thread, input).pipe(
      Effect.mapError((error) => new AutomationError({ message: automationFailure(error, "Could not read GitHub."), cause: error })),
      asOwner(owner),
    ), { signal }),
  };
}

const openThreadMachine = Effect.fnUntraced(function* (thread: ThreadParams, userId: string) {
  const loaded = yield* loadThread(thread);
  const machine = yield* prepareThreadMachine(loaded.project, loaded.thread);
  const session = yield* Sandboxes.use((sandboxes) => sandboxes.session({
    sandboxId: machine.sandbox.sandboxId,
    workDir: machine.workspace.worktreePath,
  }));
  yield* keepSandboxAwake(session.sandbox);
  const login = { sandboxId: machine.sandbox.sandboxId, holder: `automation-${nanoid()}`, userId };
  const onServer = <A, E>(effect: Effect.Effect<A, E, ServerServices>) => Effect.tryPromise(() => ServerRuntime.runPromise(effect));
  yield* holdGithubLogin({
    signIn: onServer(signInSandboxToGithub(login)),
    signOut: onServer(signOutSandboxFromGithub(login)),
    every: GITHUB_LOGIN_SYNC,
  });
  return session;
});

interface AutomationCode {
  readonly thread: ThreadParams;
  readonly code: string;
  readonly state: string;
  readonly runCount: number;
}

const runAutomationCode = Effect.fn("runAutomationCode")(function* (owner: Owner, automation: AutomationCode) {
  const services = yield* Effect.context<Services | Scope.Scope>();
  const scope = yield* Effect.scope;
  const session = yield* Effect.cached(openThreadMachine(automation.thread, owner.authorId).pipe(
    Effect.mapError((error) => new AutomationError({ message: automationFailure(error, "Could not open the thread's machine."), cause: error })),
    Effect.provideService(Scope.Scope, scope),
  ));
  const now = yield* Clock.currentTimeMillis;
  const ran = yield* Effect.tryPromise({
    try: (signal) => runCode({
      code: automation.code,
      globals: { state: Option.getOrNull(decodeState(automation.state)), now, runs: automation.runCount },
      tools: {
        ...machineCodeTools((toolSignal) => Effect.runPromiseWith(services)(session, { signal: toolSignal })),
        github: githubCodeTool(owner, automation.thread).call,
      },
      timeoutMs: RUN_TIMEOUT_MS,
      signal,
    }),
    catch: (cause) => cause instanceof CodeError ? cause : new CodeError(automationFailure(cause, "The code failed.")),
  });
  const result = decodeAutomationResult(ran.value);
  if (!result) return yield* Effect.fail(new CodeError("An automation must return nothing or { state?, done?, send?: { prompt } }.", ran.log));
  if ((JSON.stringify(result.state) ?? "").length > MAX_AUTOMATION_STATE_LENGTH) {
    return yield* Effect.fail(new CodeError(`state is larger than ${MAX_AUTOMATION_STATE_LENGTH} characters. Keep only what the next run needs.`, ran.log));
  }
  return { result, log: ran.log };
}, Effect.scoped);

const clipPrompt = (prompt: string) => prompt.length > MAX_PROMPT_CHARS ? `${prompt.slice(0, MAX_PROMPT_CHARS)}\n[The rest was left out.]` : prompt;

export const runAutomation = Effect.fn("runAutomation")(function* (wake: AutomationWake) {
  const convex = yield* ConvexServer;
  const { automationId, revision } = wake;
  const automation = yield* convex.query(api.automations.forRun, { automationId, revision });
  if (!automation) return;
  const { name, projectId, threadId, pending } = automation;
  const thread = { projectId, threadId };
  const startedAt = yield* Clock.currentTimeMillis;
  const finish = (run: Omit<AutomationRun, "startedAt">, kept: { state?: string; done?: boolean } = {}) =>
    convex.mutation(api.automations.finishRun, { automationId, revision, run: { startedAt, ...run }, ...kept });

  const ran: { result: AutomationResult; log: string } | CodeError = pending
    ? { result: { send: { prompt: pending.prompt }, done: pending.done }, log: "" }
    : yield* runAutomationCode(wake, { thread, code: automation.code, state: automation.state, runCount: automation.runCount }).pipe(
        Effect.catch((error) => Effect.succeed(error)),
      );
  if (ran instanceof CodeError) {
    yield* finish({ outcome: "failed", detail: ran.message, log: ran.log });
    return;
  }
  const { result, log } = ran;
  const state = result.state === undefined ? automation.state : JSON.stringify(result.state);
  const done = result.done ?? false;
  if (!result.send) {
    yield* finish({ outcome: "quiet", log }, { state, done });
    return;
  }
  const prompt = clipPrompt(result.send.prompt);
  if (!(yield* convex.mutation(api.automations.mayPrompt, { automationId, revision }))) return;
  const started = yield* Effect.result(startThreadAgentTurn(thread, {
    message: {
      id: nanoid(),
      role: "user",
      parts: [{ type: "text", text: automationPromptText(name, prompt) }],
      metadata: automationMessageMetadata(automationId, name),
    },
  }));
  if (started._tag === "Success") {
    yield* finish({ outcome: "prompted", detail: prompt, log }, { state, done });
  } else if (started.failure instanceof ApiError && TURN_REFUSED_FOR_NOW.has(started.failure.code)) {
    yield* convex.mutation(api.automations.holdPrompt, { automationId, revision, prompt, done, state });
  } else {
    yield* Effect.logWarning("An automation could not start a turn", started.failure);
    yield* finish({ outcome: "failed", detail: automationFailure(started.failure, "Could not start a turn."), log });
  }
}, (effect, wake) => effect.pipe(asOwner(wake)));

export const claimDueAutomations = ConvexServer.use((convex) => convex.mutation(api.automations.claimDue, {})).pipe(asServer);

const time = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function makeAutomationPort(owner: Owner, thread: ThreadParams): AutomationPort {
  const { projectId, threadId } = thread;
  const run = <A, E>(fallback: string, effect: Effect.Effect<A, E, Services>) => Effect.tryPromise({
    try: (signal) => ServerRuntime.runPromise(effect.pipe(asOwner(owner)), { signal }),
    catch: (cause) => new AutomationError({ message: automationFailure(cause, fallback), cause }),
  });
  const convex = <A, E>(use: (server: ConvexServer["Service"]) => Effect.Effect<A, E, HttpServerRequest.HttpServerRequest>) => ConvexServer.use(use);
  return {
    create: ({ code, ...input }) => run("Could not create the automation.", Effect.gen(function* () {
      yield* Effect.tryPromise({ try: () => checkCode(code), catch: (cause) => new AutomationError({ message: automationFailure(cause, "The code does not parse.") }) });
      const created = yield* convex((server) => server.mutation(api.automations.create, { threadId, code, ...input }));
      return `Created the automation "${input.name}" (${created.automationId}). It runs next at ${time(created.nextRunAt)}. The user can pause it, run it or delete it in Settings → Automations.`;
    })),

    list: () => run("Could not list the automations.", Effect.gen(function* () {
      const automations = yield* convex((server) => server.query(api.automations.list, { projectId }));
      const now = `Now: ${time(yield* Clock.currentTimeMillis)}`;
      if (automations.length === 0) return `${now}\nThis project has no automations.`;
      return [now, ...automations.map((automation) => {
        const [latest] = automation.runs;
        return [
          `## ${automation.name} (${automation.automationId})`,
          `${describeAutomationTrigger(automation.trigger, automation.timezone)} in ${automation.threadId === threadId ? "this thread" : `the thread "${automation.threadTitle}"`}`,
          `Status: ${automation.status}${automation.pausedReason ? `. ${automation.pausedReason}` : ""}${automation.nextRunAt === undefined ? "" : `, next at ${time(automation.nextRunAt)}`}`,
          latest ? `Latest run: ${time(latest.startedAt)}, ${latest.outcome}${latest.detail ? `: ${latest.detail}` : ""}` : "It has not run yet.",
          `Code:\n${automation.code}`,
        ].join("\n");
      })].join("\n\n");
    })),

    pause: ({ id }) => run("Could not pause the automation.", Effect.map(
      convex((server) => server.mutation(api.automations.setActive, { automationId: id, projectId, active: false })),
      ({ name }) => `Paused "${name}".`,
    )),

    resume: ({ id }) => run("Could not resume the automation.", Effect.map(
      convex((server) => server.mutation(api.automations.setActive, { automationId: id, projectId, active: true })),
      ({ name, nextRunAt }) => nextRunAt === undefined ? `"${name}" has no runs left.` : `Resumed "${name}". It runs next at ${time(nextRunAt)}.`,
    )),

    remove: ({ id }) => run("Could not delete the automation.", Effect.map(
      convex((server) => server.mutation(api.automations.remove, { automationId: id, projectId })),
      (name) => `Deleted "${name}".`,
    )),
  };
}
