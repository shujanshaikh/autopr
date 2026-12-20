import "@tanstack/react-start/server-only";

import { CrewError, type CrewPort } from "@autopr/agent";
import { api } from "@autopr/backend/convex/_generated/api";
import { MAX_PILOT_WAKE_RETRIES, type PilotWake } from "@autopr/backend/convex/lib/pilot";
import { pilotMessageMetadata } from "@autopr/shared/pilot";
import { ConvexError } from "convex/values";
import { Cause, Clock, Effect, Predicate, Schedule } from "effect";
import type { HttpServerRequest } from "effect/http";
import { nanoid } from "nanoid";

import { startThreadAgentTurn } from "#/lib/agent-turn-start-server";
import { chatGPTModels } from "#/lib/chatgpt-server";
import { activeChatGPT, providersWithKeys, readHarnessKeys } from "#/lib/harness-keys-server";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { ApiError } from "#/lib/api-route-server";
import { asOwner } from "#/lib/autopilot-server";
import { crewReportText, crewTranscript, describeCrewThread, formatRoster, formatThreads, reportedTurn, threadDiffText } from "#/lib/pilot-report";
import { ConvexCallError, ConvexServer } from "#/lib/convex-server";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { type ServerServices, ServerRuntime } from "#/lib/server-runtime";
import { latestBaseNote } from "#/lib/thread-machine-server";
import { readThreadDiff, shipThreadPullRequest, stopThreadTurn } from "#/lib/thread-work-server";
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

export function failureMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof WorkOSError) return error.message;
  const convexError = error instanceof ConvexCallError ? error.cause : error;
  if (convexError instanceof ConvexError && Predicate.hasProperty(convexError.data, "message") && Predicate.isString(convexError.data.message)) {
    return convexError.data.message;
  }
  return fallback;
}

export const resolveModelChoice = Effect.fnUntraced(function* (userId: string, model: string | undefined) {
  const requested = model?.trim();
  if (!requested) return undefined;
  const keys = yield* readHarnessKeys(userId);
  const chatgpt = activeChatGPT(keys);
  const providers = providersWithKeys(keys);
  const named = providers.find((provider) => requested.startsWith(`${provider}:`));
  const modelId = named ? requested.slice(named.length + 1) : requested;
  const catalog = yield* modelCatalog(providers, keys.details);
  const agentProvider = (named ? [named] : providers).find((provider) => catalog[provider]?.models.some((candidate) => candidate.id === modelId));
  if (chatgpt && (named ?? agentProvider ?? "openai") === "openai") {
    const plan = yield* chatGPTModels(userId, chatgpt.id);
    return plan.models.some((candidate) => candidate.id === modelId) ? { agentProvider: "openai" as const, agentModel: modelId } : null;
  }
  return agentProvider ? { agentProvider, agentModel: modelId } : null;
});

const sendToThread = (pilot: PilotIdentity, threadId: string, text: string) =>
  startThreadAgentTurn({ projectId: pilot.projectId, threadId }, {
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
  return yield* shipThreadPullRequest({ projectId: pilot.projectId, threadId: input.threadId }, input.draft);
});

export const REPORTED_MESSAGES = 8;

const UNSAVED_DRIVE = " Drive changes you make in this turn save when the turn ends, so this thread reads your Drive as it was before them. Put any new rule it needs in a message to it.";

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
    list: ({ show }) => run("Could not list the crew.", Effect.gen(function* () {
      const { crew, others } = yield* ConvexServer.use((convex) =>
        convex.query(api.pilots.roster, { pilotThreadId: pilot.threadId, includeProject: show === "project" }));
      if (show === "project") return formatThreads("Other threads in this project, not in your crew", others);
      if (show === "archived") return formatThreads("Your archived crew threads", crew.filter((thread) => thread.status === "archived"));
      return formatRoster(crew);
    })),

    start: ({ title, prompt, model }) => run("Could not start the crew thread.", Effect.gen(function* () {
      const crewModel = yield* resolveModelChoice(owner.authorId, model);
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

    message: ({ threadId, message, interrupt }) => run("Could not message the crew thread.", Effect.gen(function* () {
      const target = yield* member(threadId);
      const saved = yield* saveDrive;
      if (interrupt) yield* stopThreadTurn({ projectId: pilot.projectId, threadId });
      yield* sendToThread(pilot, threadId, message).pipe(
        Effect.catchIf((error) => error instanceof ApiError && error.code === "AGENT_RUN_ACTIVE", () => Effect.fail(new ApiError({
          status: 409,
          code: "AGENT_RUN_ACTIVE",
          message: `"${target.title}" is still working. Wait for its crew report, or set interrupt to stop it and send this now.`,
        }))),
      );
      return `Sent to "${target.title}". You will get a crew report when it finishes its turn.${saved ? "" : UNSAVED_DRIVE}`;
    })),

    read: ({ threadId, messages }) => run("Could not read the crew thread.", Effect.gen(function* () {
      const [target, rows] = yield* Effect.all([
        member(threadId),
        ConvexServer.use((convex) => convex.action(api.messages.listRecent, { threadId, limit: messages })),
      ], { concurrency: "unbounded" });
      return [describeCrewThread(target), crewTranscript(rows)].join("\n\n");
    })),

    diff: ({ threadId, path }) => run("Could not read the crew thread's changes.", Effect.gen(function* () {
      const target = yield* member(threadId);
      const output = yield* readThreadDiff({ projectId: pilot.projectId, threadId }, path);
      return threadDiffText(describeCrewThread(target), output);
    })),

    stop: ({ threadId }) => run("Could not stop the crew thread.", Effect.gen(function* () {
      const target = yield* member(threadId);
      const stopped = yield* stopThreadTurn({ projectId: pilot.projectId, threadId });
      return stopped ? `Stopped "${target.title}". It is idle until you message it.` : `"${target.title}" is not working.`;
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
    convex.action(api.messages.listRecent, { threadId: report.threadId, limit: REPORTED_MESSAGES }).pipe(
      Effect.map((messages) => reportedTurn(messages, report.reportedAt)),
      Effect.catch((error) => Effect.as(Effect.logWarning("Could not read a crew thread's last message", error), {})),
      Effect.map((turn) => ({ ...report, ...turn })),
    ), { concurrency: 4 });
  const messageId = nanoid();
  const started = yield* Effect.result(startThreadAgentTurn({ projectId: pending.pilot.projectId, threadId: wake.pilotThreadId },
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
      neverLaunched: true,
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
