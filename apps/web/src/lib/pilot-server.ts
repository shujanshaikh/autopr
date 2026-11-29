import "@tanstack/react-start/server-only";

import { CrewError, type CrewPort } from "@autopr/agent";
import { keepSandboxAwake, Sandboxes } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { MAX_PILOT_WAKE_RETRIES, type PilotWake } from "@autopr/backend/convex/lib/pilot";
import { CLAUDE_MODEL_IDS } from "@autopr/backend/convex/lib/claudeModels";
import { getCodexModel } from "@autopr/backend/convex/lib/codexModels";
import { GROK_FALLBACK_MODELS } from "@autopr/backend/convex/lib/grokModels";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { pilotMessageMetadata } from "@autopr/shared/pilot";
import { ConvexError } from "convex/values";
import { Cause, Clock, Effect, Predicate, Schedule } from "effect";
import type { HttpServerRequest } from "effect/http";
import { nanoid } from "nanoid";

import { startThreadAgentTurn } from "#/lib/agent-turn-start-server";
import { ApiError, failureCause, loadThread, resolveThreadWorkspace, threadSandbox } from "#/lib/api-route-server";
import { asOwner } from "#/lib/autopilot-server";
import { crewReportText, crewTranscript, describeCrewThread, formatRoster, reportedTurn } from "#/lib/pilot-report";
import { ConvexCallError, ConvexServer } from "#/lib/convex-server";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { type ServerServices, ServerRuntime } from "#/lib/server-runtime";
import { openSandboxRepo } from "#/lib/sandbox-git-server";
import { runThreadGitWorkflow } from "#/lib/thread-git-workflow-server";
import { latestBaseNote } from "#/lib/thread-machine-server";
import { WorkOSError } from "#/lib/workos-client";

export interface PilotOwner {
  readonly authorId: string;
  readonly organizationId?: string;
}

export interface PilotIdentity {
  readonly projectId: string;
  readonly threadId: string;
  readonly name: string;
}

const pilotRequest = () => new Request("https://autopr.invalid/pilot");

function failureMessage(failure: unknown, fallback: string): string {
  const error = failureCause(failure);
  if (error instanceof ApiError || error instanceof WorkOSError) return error.message;
  if (Predicate.isTagged(error, "AgentModelUnavailable") && Predicate.hasProperty(error, "cause") && error.cause instanceof Error) {
    return error.cause.message;
  }
  const convexError = error instanceof ConvexCallError ? error.cause : error;
  if (convexError instanceof ConvexError && Predicate.hasProperty(convexError.data, "message") && Predicate.isString(convexError.data.message)) {
    return convexError.data.message;
  }
  return fallback;
}

function resolveCrewModel(model: string | undefined): { agentProvider: AgentProvider; agentModel: string } | undefined | null {
  const modelId = model?.trim();
  if (!modelId) return undefined;
  if (getCodexModel(modelId)) return { agentProvider: "openai-codex", agentModel: modelId };
  if (GROK_FALLBACK_MODELS.some((candidate) => candidate === modelId)) return { agentProvider: "xai", agentModel: modelId };
  if (CLAUDE_MODEL_IDS.includes(modelId)) return { agentProvider: "anthropic", agentModel: modelId };
  return null;
}

const sendToThread = (pilot: PilotIdentity, threadId: string, text: string) =>
  startThreadAgentTurn(pilotRequest(), { projectId: pilot.projectId, threadId }, {
    message: {
      id: nanoid(),
      role: "user",
      parts: [{ type: "text", text }],
      metadata: pilotMessageMetadata("from_pilot", pilot.name),
    },
  });

const openCrewPullRequest = Effect.fn("pilot.openCrewPullRequest")(function* (
  pilot: PilotIdentity,
  input: { threadId: string; draft: boolean },
) {
  const convex = yield* ConvexServer;
  const member = yield* convex.query(api.pilots.crewMember, { pilotThreadId: pilot.threadId, threadId: input.threadId });
  if (member.status === "working") {
    return yield* new ApiError({ status: 409, code: "AGENT_RUN_ACTIVE", message: "That thread is still working. Wait for its crew report." });
  }
  const { project, thread } = yield* loadThread({ projectId: pilot.projectId, threadId: input.threadId });
  const sandbox = yield* threadSandbox(thread);
  yield* convex.mutation(api.threads.reserveThreadSandbox, { threadId: thread.threadId, sandboxId: sandbox.sandboxId });
  const workspace = yield* resolveThreadWorkspace(thread);
  const machine = yield* Sandboxes.use((sandboxes) => sandboxes.connect(sandbox));
  yield* keepSandboxAwake(machine.sandbox);
  const repo = yield* openSandboxRepo({ ...sandbox, path: workspace.worktreePath });
  const dirty = Boolean((yield* repo.git("status --porcelain")).output.trim());
  const hasPullRequest = thread.pullRequestNumber !== undefined;
  const response = yield* runThreadGitWorkflow({
    request: pilotRequest(),
    project,
    thread,
    sandbox,
    input: {
      operationId: nanoid(),
      action: hasPullRequest
        ? dirty ? "commit_push" : "push"
        : dirty ? "commit_push_create_pr" : "push_create_pr",
      pullRequestDraft: input.draft,
      requireIdle: true,
    },
  });
  const body: unknown = yield* Effect.promise(() => response.json().catch(() => null));
  const field = (name: string) => Predicate.hasProperty(body, name) ? body[name] : undefined;
  if (!response.ok || field("status") === "failed") {
    const error = field("error");
    const message = Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
      ? error.message
      : Predicate.isString(error) ? error : "The Git operation failed.";
    return yield* new ApiError({ status: 409, code: "GIT_OPERATION_FAILED", message });
  }
  const latest = yield* convex.query(api.threads.get, { threadId: thread.threadId });
  const status = field("status");
  return latest?.pullRequestUrl
    ? `Pull request #${latest.pullRequestNumber} for "${thread.title}" is ${hasPullRequest ? "updated" : "open"}: ${latest.pullRequestUrl}`
    : `Pushed "${thread.title}". The Git operation status is ${Predicate.isString(status) ? status : "unknown"}.`;
}, Effect.scoped);

const UNSAVED_DRIVE = " Your Drive changes from this turn could not be saved, so this thread reads your Drive as it was before. Put any new rule it needs in a message to it.";

export function makeCrewPort(owner: PilotOwner, pilot: PilotIdentity, saveDrive: Effect.Effect<boolean>): CrewPort {
  const run = <A, E>(
    fallback: string,
    effect: Effect.Effect<A, E, ServerServices | HttpServerRequest.HttpServerRequest>,
  ) => Effect.tryPromise({
    try: (signal) => ServerRuntime.runPromise(effect.pipe(asOwner(owner)), { signal }),
    catch: (cause) => new CrewError({ message: failureMessage(cause, fallback), cause }),
  });
  const member = (threadId: string) =>
    ConvexServer.use((convex) => convex.query(api.pilots.crewMember, { pilotThreadId: pilot.threadId, threadId }));

  return {
    list: ({ includeProject }) => run("Could not list the crew.", Effect.gen(function* () {
      const { crew, others } = yield* ConvexServer.use((convex) =>
        convex.query(api.pilots.roster, { pilotThreadId: pilot.threadId, includeProject }));
      return [
        formatRoster(crew),
        ...(includeProject
          ? [others.length === 0
            ? "No other active threads in this project."
            : ["Other threads in this project, not in your crew:", ...others.map((thread) => `- ${describeCrewThread(thread)}`)].join("\n")]
          : []),
      ].join("\n\n");
    })),

    start: ({ title, prompt, model }) => run("Could not start the crew thread.", Effect.gen(function* () {
      const crewModel = resolveCrewModel(model);
      if (crewModel === null) {
        return yield* new ApiError({ status: 400, code: "UNKNOWN_MODEL", message: `"${model}" is not a model this workspace can run.` });
      }
      const threadId = yield* ConvexServer.use((convex) =>
        convex.mutation(api.pilots.startCrewThread, { pilotThreadId: pilot.threadId, title, ...crewModel }));
      const unsaved = (yield* saveDrive) ? "" : UNSAVED_DRIVE;
      const started = yield* Effect.result(sendToThread(pilot, threadId, prompt));
      return started._tag === "Success"
        ? `Started crew thread ${threadId} "${title}". You will get a crew report when it finishes its turn.${unsaved}`
        : `Created crew thread ${threadId} "${title}", but its first turn did not start: ${failureMessage(started.failure, "unknown error")} Send the brief again with crew_message.`;
    })),

    message: ({ threadId, message }) => run("Could not message the crew thread.", Effect.gen(function* () {
      const target = yield* member(threadId);
      const unsaved = (yield* saveDrive) ? "" : UNSAVED_DRIVE;
      yield* sendToThread(pilot, threadId, message).pipe(
        Effect.catchIf(
          (error) => error instanceof ApiError && error.code === "AGENT_RUN_ACTIVE",
          () => Effect.fail(new ApiError({
            status: 409,
            code: "AGENT_RUN_ACTIVE",
            message: `"${target.title}" is still working. Wait for its crew report, then send the message.`,
          })),
        ),
      );
      return `Sent to "${target.title}". You will get a crew report when it finishes its turn.${unsaved}`;
    })),

    read: ({ threadId, messages }) => run("Could not read the crew thread.", Effect.gen(function* () {
      const target = yield* member(threadId);
      const rows = yield* ConvexServer.use((convex) => convex.action(api.messages.listByThreadHydrated, { threadId }));
      return [describeCrewThread(target), crewTranscript(rows, messages)].join("\n\n");
    })),

    add: ({ threadId }) => run("Could not add the thread to the crew.", Effect.gen(function* () {
      yield* ConvexServer.use((convex) => convex.mutation(api.pilots.addToCrew, { pilotThreadId: pilot.threadId, threadId }));
      return `Thread ${threadId} is now in your crew.`;
    })),

    release: ({ threadId, archive }) => run("Could not release the crew thread.", Effect.gen(function* () {
      const target = yield* member(threadId);
      yield* ConvexServer.use((convex) => archive
        ? convex.mutation(api.threads.setSettlement, { threadId, settled: true })
        : convex.mutation(api.pilots.removeFromCrew, { threadId }));
      return archive
        ? `Archived "${target.title}". It stays in your crew.`
        : `Released "${target.title}" to the user's thread list.`;
    })),

    openPullRequest: (input) => run("Could not open the pull request.", openCrewPullRequest(pilot, input)),
  };
}

export const pilotBaseNote = (owner: PilotOwner, pilot: PilotIdentity) =>
  Effect.tryPromise((signal) => ServerRuntime.runPromise(latestBaseNote(pilot).pipe(asOwner(owner)), { signal })).pipe(
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not run the Pilot's base branch check", error), undefined)),
  );

export const runPilotWake = Effect.fn("runPilotWake")(function* (wake: PilotWake) {
  const convex = yield* ConvexServer;
  const pending = yield* convex.query(api.pilots.pendingReports, { pilotThreadId: wake.pilotThreadId });
  if (pending.status !== "ready" || pending.reports.length === 0) return;
  const reports = yield* Effect.forEach(pending.reports, (report) =>
    convex.action(api.messages.listByThreadHydrated, { threadId: report.threadId }).pipe(
      Effect.map((messages) => reportedTurn(messages, report.reportedAt)),
      Effect.catch((error) => Effect.as(Effect.logWarning("Could not read a crew thread's last message", error), {})),
      Effect.map((turn) => ({ ...report, ...turn })),
    ), { concurrency: 4 });
  const messageId = nanoid();
  const started = yield* Effect.result(startThreadAgentTurn(
    pilotRequest(),
    { projectId: pending.pilot.projectId, threadId: wake.pilotThreadId },
    {
      message: {
        id: messageId,
        role: "user",
        parts: [{ type: "text", text: crewReportText(reports) }],
        metadata: pilotMessageMetadata("crew_report", pending.pilot.name, reports.map((report) => ({
          threadId: report.threadId,
          title: report.title,
          status: report.status,
          reportedAt: report.reportedAt,
          ...(report.pullRequest ? { pullRequest: { number: report.pullRequest.number, url: report.pullRequest.url } } : {}),
        }))),
      },
    },
  ));
  if (started._tag === "Failure") {
    const expected = started.failure instanceof ApiError
      && (started.failure.code === "AGENT_RUN_ACTIVE" || started.failure.code === "PILOT_WAKE_STALE");
    if (expected) return;
    yield* Effect.logWarning("The Pilot could not start a turn for its crew reports", started.failure);
    yield* convex.mutation(api.pilots.restoreReports, {
      pilotThreadId: wake.pilotThreadId,
      messageId,
      reports: pending.reports.map(({ threadId, reportedAt }) => ({ threadId, reportedAt })),
    });
    const retry = (wake.retry ?? 0) + 1;
    const rescheduled = retry <= MAX_PILOT_WAKE_RETRIES && (yield* Effect.tryPromise(() => triggerPilotWake({ ...wake, retry })).pipe(
      Effect.retry({ times: 2, schedule: Schedule.exponential("1 second") }),
      Effect.as(true),
      Effect.catch((error) => Effect.as(Effect.logWarning("Could not schedule another Pilot wake", error), false)),
    ));
    if (rescheduled) return;
    yield* convex.mutation(api.threads.recordAgentRunIssue, {
      threadId: wake.pilotThreadId,
      issue: {
        runId: `pilot-wake-${nanoid()}`,
        message: `Crew reports are waiting, but the Pilot could not start a turn: ${failureMessage(started.failure, "check its model connection and its machine.")}`,
        occurredAt: yield* Clock.currentTimeMillis,
      },
    });
  }
}, (effect, wake) => effect.pipe(
  asOwner(wake),
  Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause)
    : Effect.logError("Could not deliver crew reports to the Pilot", Cause.squash(cause))),
));
