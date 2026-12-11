import {
  compactionNotices,
  earlierTurns,
  harnessSystemPrompt,
  machineTools,
  meteredModel,
  pilotInstructions,
  prepareTurnMachine,
  replayChunks,
  resumableParts,
  resumeMessages,
  streamHarnessTurn,
  subagentInstructions,
  TurnRecorder,
  type LoopUsage,
} from "@autopr/agent";
import { BoatCredentials, DeviceLost, keepSandboxAwake, type SandboxError, Sandboxes, writeSandboxFile, type SandboxSession } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { MAX_RUN_RECOVERIES } from "@autopr/backend/convex/lib/agentRun";
import type { RunOutcome } from "@autopr/backend/convex/lib/autopilot";
import { deviceMachineContext } from "@autopr/backend/convex/lib/threadMachine";
import { MAX_CREW_THREADS } from "@autopr/backend/convex/lib/pilot";
import { isDockSandbox } from "@autopr/shared/dock";
import { getAssistantRunCost, getAssistantRunUsage } from "@autopr/shared/assistant-message-metadata";
import { threadArtifactsDir } from "@autopr/shared/workspace-artifacts";
import { idempotencyKeys, runs, task, tasks } from "@trigger.dev/sdk";
import type { FunctionReturnType } from "convex/server";
import { toUIMessageStream, type ModelMessage, type ToolSet, type UIMessage, type UIMessageChunk } from "ai";
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Predicate, Schedule, Schema, Semaphore } from "effect";

import { makeAgentTurnDrive } from "#/lib/agent-drive";
import { userModel } from "#/lib/agent-model-server";
import { displayAgentError } from "#/lib/agent-run-issue";
import { agentRunIssueFromError } from "#/lib/agent-run-issue-server";
import { turnTools } from "#/lib/agent-tools-server";
import { type AutopilotRunFinished, releaseAutopilotPublishAs } from "#/lib/autopilot-server";
import { triggerAutopilotAfterRun } from "#/lib/autopilot-trigger";
import { sanitizeStoppedAssistantParts, toUIMessage } from "#/lib/chat-messages";
import { turnRunMetrics } from "#/lib/harness-metrics";
import { harnessPromptText } from "#/lib/harness-prompt";
import { modelPrice, stepCost } from "#/lib/model-price-server";
import { pilotBaseNote } from "#/lib/pilot-server";
import { triggerPilotWake } from "#/lib/pilot-trigger";
import { triggerSubagentWake } from "#/lib/subagent-trigger";
import { formatPullRequestCiContext } from "#/lib/pull-request-ci";
import { type SandboxGithubLogin, githubTurnContext, holdGithubLogin, signInSandboxToGithub, signOutSandboxFromGithub } from "#/lib/sandbox-github-signin-server";
import { ServerRuntime, type ServerServices } from "#/lib/server-runtime";
import {
  AGENT_IDEMPOTENCY_KEY_TTL,
  AGENT_TASK_ID,
  agentRunTags,
  type AgentPromptFile,
  type AgentTaskOptions,
  type AgentTaskPayload,
} from "#/lib/trigger-agent-contract";
import { AgentConvex, type AgentConvexError, PersistenceGrantInvalid, withAgentBoat } from "#/trigger/convex";
import { deviceOnline } from "#/trigger/device-wait";
import { WorkerRuntime } from "#/trigger/runtime";
import { replySaves } from "#/trigger/reply-saves";
import { AgentStreamError, AgentUIStream } from "#/trigger/streams";

export class AgentTurnFailed extends Schema.TaggedError<AgentTurnFailed>()("AgentTurnFailed", {
  message: Schema.String,
}) {}

export type TurnOutcome = { readonly status: "finished" } | { readonly status: "failed"; readonly error: unknown };

export interface AgentRunAttempt {
  readonly runId: string;
  readonly attempt: number;
}

const grantArgs = ({ persistenceToken, threadId, assistantMessageId }: AgentTaskOptions) =>
  ({ persistenceToken, threadId, assistantMessageId });

const isAbortError = (error: unknown, depth = 0): boolean =>
  Predicate.isError(error) && (error.name === "AbortError" || (depth < 5 && isAbortError(error.cause, depth + 1)));

const isCancellation = (cause: Cause.Cause<unknown>) => Cause.hasInterrupts(cause) || isAbortError(Cause.squash(cause));

const wakePilot = ({ pilot, userId }: AgentTaskOptions) =>
  pilot
    ? Effect.tryPromise(() => triggerPilotWake({
        pilotThreadId: pilot.threadId,
        authorId: userId,
        organizationId: pilot.organizationId,
      })).pipe(
        Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
        Effect.catch((error) => Effect.logError("Failed to wake the Pilot after the run", error)),
      )
    : Effect.void;

const wakeSubagentThreads = ({ userId, organizationId }: AgentTaskOptions, threadIds: ReadonlyArray<string>) =>
  Effect.forEach(threadIds, (threadId) => Effect.tryPromise(() => triggerSubagentWake({
    threadId,
    authorId: userId,
    ...(organizationId ? { organizationId } : {}),
  })).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
    Effect.catch((error) => Effect.logError("Failed to wake a thread for its subagent reports", error)),
  ), { discard: true });

type RunFinishedFromAgent = FunctionReturnType<typeof api.threads.markRunFinishedFromAgent>;

const afterRun = (options: AgentTaskOptions) => (finished: RunFinishedFromAgent) =>
  continueAutopilot(finished.autopilot).pipe(
    Effect.andThen(wakePilot(options)),
    Effect.andThen(wakeSubagentThreads(options, finished.wake)),
  );

const continueAutopilot = (followUp: AutopilotRunFinished | null) =>
  followUp
    ? Effect.tryPromise(() => triggerAutopilotAfterRun(followUp)).pipe(
        Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
        Effect.catch((error) => Effect.logError("Failed to continue autopilot after the run", error).pipe(
          Effect.andThen(followUp.automatic
            ? Effect.tryPromise(() => ServerRuntime.runPromise(releaseAutopilotPublishAs(followUp))).pipe(
                Effect.catch((releaseError) => Effect.logError("Failed to release the autopilot publish lease", releaseError)),
              )
            : Effect.void),
        )),
      )
    : Effect.void;

const markRunFinished = (options: AgentTaskOptions, runId: string, outcome: RunOutcome) =>
  AgentConvex.use((convex) => convex.action(api.threads.markRunFinishedFromAgent, { ...grantArgs(options), runId, outcome })).pipe(
    Effect.flatMap(afterRun(options)),
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.void),
  );

const describedFailure = (error: unknown): unknown =>
  error instanceof AgentStreamError ? describedFailure(error.cause) : error;

const recordRunIssue = Effect.fn("recordRunIssue")(function* (options: AgentTaskOptions, error: unknown, run: AgentRunAttempt) {
  const issue = yield* agentRunIssueFromError(describedFailure(error), run.runId, run.attempt);
  return yield* AgentConvex.use((convex) => convex.action(api.threads.recordAgentRunIssueFromAgent, { ...grantArgs(options), issue })).pipe(
    Effect.flatMap(afterRun(options)),
    Effect.as(true),
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.succeed(false)),
  );
}, Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
  ? Effect.failCause(cause)
  : Effect.as(Effect.logError("Failed to record agent run issue", Cause.squash(cause)), false)));

const closeStream = (failureMessage: string) =>
  AgentUIStream.use((stream) => stream.append({ type: "finish" })).pipe(
    Effect.catch((error) => Effect.logError(failureMessage, error)),
  );

export const settleAgentRun = Effect.fn("settleAgentRun")(
  function* <E, R>(options: AgentTaskOptions, run: AgentRunAttempt, turn: Effect.Effect<TurnOutcome | "handed-over", E, R>) {
    yield* AgentUIStream.use((stream) => stream.append({ type: "start", messageId: options.assistantMessageId }));
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      let streamed = false;
      const finished = yield* Effect.exit(restore(Effect.gen(function* () {
        const outcome = yield* turn;
        streamed = true;
        if (outcome === "handed-over") return;
        if (outcome.status === "finished") return yield* markRunFinished(options, run.runId, "succeeded");
        const recorded = yield* recordRunIssue(options, outcome.error, run);
        if (!recorded) yield* markRunFinished(options, run.runId, "failed");
      })));
      if (Exit.isSuccess(finished)) return;

      const cancelled = isCancellation(finished.cause);
      const settled = cancelled ? false : yield* recordRunIssue(options, Cause.squash(finished.cause), run);
      if (!streamed && !cancelled) yield* closeStream("Failed to close assistant stream");
      if (!settled) {
        yield* markRunFinished(options, run.runId, cancelled ? "cancelled" : "failed").pipe(
          Effect.catchIf(() => cancelled, () => Effect.void),
        );
      }
      return yield* finished;
    }));
  },
);

const SAFE_FILE_NAME = /[^A-Za-z0-9._-]+/g;
const MAX_INLINE_IMAGE_BYTES = 4 * 1_024 * 1_024;

interface Attachment {
  readonly path: string;
  readonly image?: { readonly mediaType: string; readonly data: Uint8Array } | undefined;
}

const writeAttachment = Effect.fnUntraced(function* (session: SandboxSession, path: string, file: AgentPromptFile) {
  const downloaded = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(file.url, { signal });
      if (!response.ok) throw new Error(`Could not download ${file.filename ?? "an attachment"} (${response.status}).`);
      return new Uint8Array(await response.arrayBuffer());
    },
    catch: (cause) => new AgentTurnFailed({ message: cause instanceof Error ? cause.message : "Could not download an attachment." }),
  });
  yield* writeSandboxFile(session, path, downloaded);
  const inline = file.mediaType.startsWith("image/") && downloaded.byteLength <= MAX_INLINE_IMAGE_BYTES;
  return { path, ...(inline ? { image: { mediaType: file.mediaType, data: downloaded } } : {}) } satisfies Attachment;
});

const writeAttachments = Effect.fn("writeAttachments")(function* (session: SandboxSession, options: AgentTaskOptions, files: readonly AgentPromptFile[], resumed: boolean) {
  const prefix = `${session.sandbox.home}/attachments/${options.threadId}/${options.startedAt}`;
  return yield* Effect.forEach(files, (file, index): Effect.Effect<Attachment, AgentTurnFailed | SandboxError> => {
    const name = (file.filename ?? `attachment-${index + 1}`).replace(SAFE_FILE_NAME, "-").slice(-120) || `attachment-${index + 1}`;
    const path = `${prefix}-${index + 1}-${name}`;
    return writeAttachment(session, path, file).pipe(
      Effect.catchIf(() => resumed, (error) => Effect.as(
        Effect.logWarning("Could not fetch an attachment again for the resumed turn", error),
        { path } satisfies Attachment,
      )),
    );
  }, { concurrency: 4 });
});

const GITHUB_TOKEN_SYNC = Duration.minutes(2);

const onServer = <A, E>(effect: Effect.Effect<A, E, ServerServices>) =>
  Effect.flatMap(Effect.service(BoatCredentials), (boat) =>
    Effect.tryPromise(() => ServerRuntime.runPromise(Effect.provideService(effect, BoatCredentials, boat))));

const DEVICE_GITHUB = "GitHub: git and gh use the user's own sign-in on this computer. If one is not signed in, tell the user instead of signing in for them.";

const signInForTurn = (login: SandboxGithubLogin) => holdGithubLogin({
  signIn: onServer(signInSandboxToGithub(login)),
  signOut: onServer(signOutSandboxFromGithub(login)),
  every: GITHUB_TOKEN_SYNC,
});

const PERSIST_EVERY = Duration.seconds(5);
const HAND_OVER_AFTER = Duration.minutes(45);
const MAX_HANDOVERS = 8;
const MAX_PARKS = 20;
const HISTORY_MESSAGES = 50;
const RUN_STOP_GRACE = Duration.seconds(15);

type Resume = NonNullable<AgentTaskPayload["resume"]>;
type HandOver = "long-turn" | "worker-lost" | "device-lost";

const handOverTurn = Effect.fn("handOverTurn")(function* (
  payload: AgentTaskPayload,
  runId: string,
  reason: HandOver,
): Effect.fn.Return<"handed-over", AgentTurnFailed | AgentConvexError | PersistenceGrantInvalid, AgentConvex> {
  const { options } = payload;
  const resume: Resume = {
    from: runId,
    handovers: (payload.resume?.handovers ?? 0) + (reason === "long-turn" ? 1 : 0),
    recoveries: (payload.resume?.recoveries ?? 0) + (reason === "worker-lost" ? 1 : 0),
    parks: (payload.resume?.parks ?? 0) + (reason === "device-lost" ? 1 : 0),
  };
  if (resume.parks > MAX_PARKS) {
    return yield* new AgentTurnFailed({ message: "This thread's device kept disconnecting, so the turn stopped. Send a message to continue." });
  }
  if (resume.recoveries > MAX_RUN_RECOVERIES) {
    return yield* new AgentTurnFailed({ message: "The agent's worker kept failing, so the turn stopped. Send a message to continue." });
  }
  if (resume.handovers > MAX_HANDOVERS) {
    return yield* new AgentTurnFailed({ message: "The turn ran for six hours without finishing, so it stopped. Send a message to continue." });
  }
  const next = yield* Effect.tryPromise({
    try: async (): Promise<{ id: string }> => tasks.trigger<typeof agentTask>(AGENT_TASK_ID, { ...payload, resume }, {
      idempotencyKey: await idempotencyKeys.create(["agent-handover", runId], { scope: "global" }),
      idempotencyKeyTTL: AGENT_IDEMPOTENCY_KEY_TTL,
      tags: agentRunTags(options),
      metadata: { projectId: options.projectId, threadId: options.threadId, assistantMessageId: options.assistantMessageId },
    }),
    catch: (cause) => new AgentTurnFailed({ message: `Could not move the running turn to a new worker: ${cause instanceof Error ? cause.message : String(cause)}` }),
  });
  const moved = yield* AgentConvex.use((convex) =>
    convex.action(api.threads.handOverRunFromAgent, { ...grantArgs(options), fromRunId: runId, toRunId: next.id })).pipe(
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.succeed(true)),
  );
  if (!moved) {
    yield* Effect.tryPromise(() => runs.cancel(next.id)).pipe(Effect.ignore);
    return yield* new AgentTurnFailed({ message: "The turn could not move to a new worker because the thread moved on." });
  }
  yield* Effect.logInfo("Moved the running turn to a new worker").pipe(Effect.annotateLogs({ from: runId, to: next.id, reason }));
  return "handed-over" as const;
});

const loadConversation = Effect.fn("loadConversation")(function* (options: AgentTaskOptions) {
  const found = yield* AgentConvex.use((convex) =>
    convex.action(api.messages.listThreadFromAgent, { ...grantArgs(options), limit: HISTORY_MESSAGES }));
  const rows = (found?.messages ?? []).map(toUIMessage);
  const current = rows.findIndex((row) => row.id === options.userMessageId);
  const before = (current >= 0 ? rows.slice(0, current) : rows)
    .filter((row) => row.id !== options.userMessageId && row.id !== options.assistantMessageId);
  const assistant = rows.find((row) => row.id === options.assistantMessageId);
  const earlier = earlierTurns(before);
  return {
    earlier: { messages: earlier.messages, omitted: earlier.omitted > 0 || Boolean(found?.older) },
    partial: resumableParts(assistant?.parts ?? []),
    metadata: assistant?.metadata,
  };
});

const today = Effect.map(Clock.currentTimeMillis, (now) => new Date(now).toISOString().slice(0, 10));

const prepareTurn = Effect.fn("prepareAgentTurn")(function* (payload: AgentTaskPayload, runId: string, sandboxId: string) {
  const { options, prompt } = payload;
  const convex = yield* AgentConvex;
  const resumed = payload.resume !== undefined;
  const github = isDockSandbox(sandboxId)
    ? DEVICE_GITHUB
    : githubTurnContext(yield* signInForTurn({ sandboxId, holder: runId, userId: options.userId }));
  const pilotNote = options.pilot?.role === "pilot" && !resumed
    ? yield* pilotBaseNote(
        { authorId: options.userId, organizationId: options.pilot.organizationId },
        { projectId: options.projectId, threadId: options.threadId, name: options.pilot.name },
      )
    : undefined;
  const session = yield* Sandboxes.use((sandboxes) => sandboxes.session({
    cacheKey: options.sandboxCacheKey,
    sandboxId,
    workDir: options.sandboxWorkDir,
  }));
  const { device } = session.sandbox;
  yield* keepSandboxAwake(session.sandbox);
  yield* convex.action(api.threads.markSandboxAwakeFromAgent, grantArgs(options)).pipe(
    Effect.catch((error) => Effect.logWarning("Could not record that the sandbox is awake", error)),
  );
  const drive = yield* makeAgentTurnDrive(grantArgs(options));
  const [machine, unmetered, conversation, attachments, price] = yield* Effect.all([
    prepareTurnMachine(session, resumed ? "resumed" : { threadId: options.threadId, label: prompt.text }, drive.load),
    userModel(options.userId, {
      provider: options.model.provider,
      model: options.model.modelId,
      reasoningEffort: options.model.reasoningEffort,
      cacheKey: options.threadId,
    }),
    loadConversation(options),
    writeAttachments(session, options, prompt.files, resumed),
    modelPrice(options.model.provider, options.model.modelId),
  ], { concurrency: "unbounded" });
  yield* Effect.forkScoped(drive.recordSkills(machine.skills));
  const savingDrive = yield* Semaphore.make(1);
  const saveDrive = (machine.drive ? drive.save(machine.drive) : Effect.succeed(true)).pipe(savingDrive.withPermits(1));
  const storedUsage = getAssistantRunUsage(conversation.metadata);
  const storedCost = storedUsage ? getAssistantRunCost(conversation.metadata)?.total : 0;
  const spent = { cost: price ? storedCost : undefined };
  const model = price
    ? meteredModel(unmetered, (usage) => {
        if (spent.cost !== undefined) spent.cost += stepCost(price, usage);
      })
    : unmetered;
  const tools: ToolSet = {
    ...machineTools(session, options.subagent?.placement === "shared" ? "read" : "write", model),
    ...(yield* turnTools({
      grant: grantArgs(options),
      projectId: options.projectId,
      userId: options.userId,
      organizationId: options.organizationId,
      sandboxId,
      subagents: options.canStartSubagents ? { path: options.subagent?.path } : undefined,
      pilot: options.pilot?.role === "pilot" ? options.pilot : undefined,
      saveDrive,
    })),
  };
  const text = harnessPromptText({
    text: prompt.text,
    attachments: attachments.map((attachment) => attachment.path),
    workDir: options.sandboxWorkDir,
    repository: options.repository,
    branch: options.repoBranch,
    baseBranch: options.repoBaseBranch,
    sideThread: options.sideThread,
    notes: [
      options.mainThreadNote,
      device ? deviceMachineContext(device.name) : undefined,
      options.machineContext,
      github,
      options.pullRequestCi ? formatPullRequestCiContext(options.pullRequestCi) : undefined,
      pilotNote,
      options.pilot?.roster,
    ],
    machine,
    artifactsDir: `${options.sandboxWorkDir}/${threadArtifactsDir(options.threadId)}`,
    earlierMessages: { shown: conversation.earlier.messages.length, omitted: conversation.earlier.omitted },
    today: yield* today,
  });
  const messages: ModelMessage[] = [
    ...conversation.earlier.messages,
    {
      role: "user",
      content: [
        { type: "text", text },
        ...attachments.flatMap(({ image }) => image ? [{ type: "file" as const, mediaType: image.mediaType, data: image.data }] : []),
      ],
    },
    ...(yield* Effect.promise(() => resumeMessages(conversation.partial, tools))),
  ];
  const instructions = harnessSystemPrompt({
    toolNames: Object.keys(tools),
    family: model.family,
    device: device?.name,
    rules: [
      options.pilot
        ? pilotInstructions({ role: options.pilot.role, name: options.pilot.name, threadId: options.threadId, maxCrewThreads: MAX_CREW_THREADS })
        : undefined,
      options.subagent
        ? subagentInstructions({ path: options.subagent.path, placement: options.subagent.placement, canSpawn: options.canStartSubagents })
        : undefined,
    ].filter(Boolean).join("\n\n") || undefined,
  });
  return { model, tools, messages, instructions, saveDrive, spent, partial: conversation.partial, storedUsage };
});

class DeviceDisconnected extends Schema.TaggedError<DeviceDisconnected>()("DeviceDisconnected", {}) {}

type PreparedTurn = Effect.Success<ReturnType<typeof prepareTurn>>;

function tokenTotals(prepared: PreparedTurn, usage: LoopUsage) {
  const stored = prepared.storedUsage;
  const inputTokens = (stored?.inputTokens ?? 0) + usage.inputTokens;
  const outputTokens = (stored?.outputTokens ?? 0) + usage.outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedInputTokens: (stored?.cachedInputTokens ?? 0) + usage.cachedInputTokens,
    cacheWriteTokens: (stored?.cacheWriteTokens ?? 0) + usage.cacheWriteTokens,
    ...(prepared.spent.cost === undefined ? {} : { cost: { total: prepared.spent.cost } }),
  };
}

const finishedRun = (options: AgentTaskOptions, completedAt: number) => ({
  startedAt: options.startedAt,
  completedAt,
  durationSeconds: Math.max(0, Math.round((completedAt - options.startedAt) / 1_000)),
});

const runTurn = Effect.fn("runAgentTurn")(function* (
  options: AgentTaskOptions,
  prepared: PreparedTurn,
  stopAt: number,
  deviceLost: Effect.Effect<DeviceDisconnected>,
) {
  const convex = yield* AgentConvex;
  const stream = yield* AgentUIStream;
  const recorder = new TurnRecorder(prepared.partial);
  const abort = new AbortController();
  yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()));
  const turn = streamHarnessTurn({
    model: prepared.model,
    instructions: prepared.instructions,
    messages: prepared.messages,
    tools: prepared.tools,
    signal: abort.signal,
    stopAt,
  });
  const interim = () => ({ usage: tokenTotals(prepared, turn.usage), run: { startedAt: options.startedAt } });
  const saveReply = replySaves();
  const save = (parts: UIMessage["parts"], metadata: unknown, extra: { metrics?: ReturnType<typeof turnRunMetrics> } = {}) =>
    saveReply(parts, (slice) => convex.action(api.messages.patchAssistantFromAgent, { ...grantArgs(options), ...slice, metadata, ...extra }))
      .pipe(Effect.uninterruptible);

  let saved: string | undefined;
  const saveProgress = Effect.suspend(() => {
    const current = `${recorder.version}:${prepared.spent.cost ?? 0}`;
    if (current === saved) return Effect.void;
    return save(recorder.parts, interim()).pipe(Effect.tap(() => Effect.sync(() => {
      saved = current;
    })));
  }).pipe(Effect.catch((error) => Effect.logWarning("Could not save the turn's progress", error)));
  const saving = yield* Effect.forkScoped(Effect.repeat(Effect.andThen(Effect.sleep(PERSIST_EVERY), saveProgress), Schedule.forever));

  yield* Effect.forEach(replayChunks(prepared.partial), (chunk) => stream.append(chunk), { discard: true });
  const notices = compactionNotices();
  const chunks = toUIMessageStream({ stream: turn.stream, tools: prepared.tools, sendStart: false, sendFinish: false, onError: displayAgentError })
    .pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(received, controller) {
        if (received.type === "error" || received.type === "abort") return;
        for (const chunk of notices(received)) {
          recorder.apply(chunk);
          controller.enqueue(chunk);
        }
      },
    }));
  const lost = yield* stream.pipe(chunks).pipe(
    Effect.as(undefined),
    Effect.catchIf((error) => !isAbortError(error), (error) => Effect.succeed(error)),
    Effect.raceFirst(deviceLost),
    Effect.onInterrupt(() => Effect.sync(() => abort.abort()).pipe(
      Effect.andThen(Fiber.interrupt(saving)),
      Effect.andThen(Clock.currentTimeMillis),
      Effect.flatMap((stoppedAt) => save(sanitizeStoppedAssistantParts(recorder.parts), {
        usage: tokenTotals(prepared, turn.usage),
        run: finishedRun(options, stoppedAt),
      })),
      Effect.timeout("10 seconds"),
      Effect.ignore,
    )),
  );
  if (lost) abort.abort();
  yield* Fiber.interrupt(saving);
  const end = lost ? { status: "lost" as const, error: lost } : yield* Effect.promise(() => turn.end());
  return { end, recorder, usage: turn.usage, save };
});

export const streamAgentTurn = Effect.fn("streamAgentTurn")(function* (payload: AgentTaskPayload, runId: string) {
  const { options } = payload;
  const convex = yield* AgentConvex;
  const sandboxId = options.sandboxId;
  if (!sandboxId) return yield* new AgentTurnFailed({ message: "This thread has no machine to run on." });
  if (payload.resume) {
    const claimed = yield* convex.action(api.threads.handOverRunFromAgent, { ...grantArgs(options), fromRunId: payload.resume.from, toRunId: runId });
    if (!claimed) {
      yield* Effect.logInfo("The turn ended before this worker could continue it").pipe(Effect.annotateLogs({ from: payload.resume.from, runId }));
      return "handed-over" as const;
    }
  } else {
    yield* convex.action(api.threads.markTaskTurnStartedFromAgent, { ...grantArgs(options), runId, sandboxId });
  }
  yield* deviceOnline(sandboxId, runId);
  const stopAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(HAND_OVER_AFTER);
  const disconnected = yield* Deferred.make<void>();
  const deviceLost = Effect.as(Deferred.await(disconnected), new DeviceDisconnected());
  const prepared = yield* prepareTurn(payload, runId, sandboxId).pipe(
    Effect.provideService(DeviceLost, Option.some(Effect.asVoid(Deferred.succeed(disconnected, undefined)))),
    Effect.raceFirst(deviceLost),
  );
  if (prepared instanceof DeviceDisconnected) return yield* handOverTurn(payload, runId, "device-lost");
  const { end, recorder, usage, save } = yield* runTurn(options, prepared, stopAt, deviceLost);
  const completedAt = yield* Clock.currentTimeMillis;
  const tokens = tokenTotals(prepared, usage);
  if (end.status === "out-of-time" || end.status === "lost") {
    const lost = end.status === "lost";
    const reason = !lost ? "long-turn" : end.error instanceof DeviceDisconnected ? "device-lost" : "worker-lost";
    if (lost) yield* Effect.logWarning("The turn was cut off; moving it to a new worker", reason, end.error);
    yield* save(lost ? resumableParts(recorder.parts) : recorder.parts, { usage: tokens, run: { startedAt: options.startedAt } });
    return yield* handOverTurn(payload, runId, reason);
  }
  const metadata = { usage: tokens, contextUsage: { totalTokens: usage.contextTokens }, run: finishedRun(options, completedAt) };
  const parts = sanitizeStoppedAssistantParts(recorder.parts);
  yield* save(parts, metadata, {
    metrics: turnRunMetrics(options, parts, { durationMs: completedAt - options.startedAt, ...tokens }),
  });
  yield* Effect.raceFirst(prepared.saveDrive, deviceLost);
  yield* AgentUIStream.use((stream) => stream.append({ type: "message-metadata", messageMetadata: metadata }));
  yield* AgentUIStream.use((stream) => stream.append({ type: "finish" }));
  return end.status === "failed" ? { status: "failed", error: end.error } satisfies TurnOutcome : { status: "finished" } satisfies TurnOutcome;
}, Effect.scoped);

const finishCancelledRun = (options: AgentTaskOptions, runId: string) =>
  Effect.all([
    closeStream("Failed to close cancelled assistant stream"),
    markRunFinished(options, runId, "cancelled").pipe(
      Effect.catch((error) => Effect.logError("Failed to mark cancelled agent run as finished", error)),
    ),
  ], { concurrency: "unbounded", discard: true });

const attemptOf = (ctx: { run: { id: string }; attempt: { number: number } }): AgentRunAttempt =>
  ({ runId: ctx.run.id, attempt: ctx.attempt.number });

export const agentTask = task<typeof AGENT_TASK_ID, AgentTaskPayload, { ok: true }>({
  id: AGENT_TASK_ID,
  machine: "small-1x",
  retry: {
    maxAttempts: 1,
  },
  onFailure: ({ payload, error, ctx, signal }) => WorkerRuntime.runPromise(Effect.gen(function* () {
    if (signal.aborted || isAbortError(error)) return;
    yield* recordRunIssue(payload.options, error, attemptOf(ctx));
  })),
  onCancel: ({ payload, ctx, runPromise }) => WorkerRuntime.runPromise(
    Effect.promise(() => runPromise.then(() => undefined, () => undefined)).pipe(
      Effect.timeout(RUN_STOP_GRACE),
      Effect.ignore,
      Effect.andThen(finishCancelledRun(payload.options, ctx.run.id)),
    ),
  ),
  run: (payload: AgentTaskPayload, { ctx, signal }) => WorkerRuntime.runPromise(
    settleAgentRun(
      payload.options,
      attemptOf(ctx),
      streamAgentTurn(payload, ctx.run.id).pipe(withAgentBoat(grantArgs(payload.options))),
    ).pipe(
      Effect.as({ ok: true as const }),
    ),
    { signal },
  ),
});
