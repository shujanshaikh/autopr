import {
  buildConversation,
  contextLimit,
  harnessSystemPrompt,
  machineTools,
  ModelError,
  pilotInstructions,
  prepareTurnMachine,
  replayChunks,
  resumableParts,
  startAgentLoop,
  subagentInstructions,
  type HarnessModel,
  type LoopUsage,
} from "@autopr/agent";
import { BoatCredentials, keepSandboxAwake, SANDBOX_HOME, type SandboxError, Sandboxes, writeSandboxFile, type SandboxSession } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { MAX_RUN_RECOVERIES } from "@autopr/backend/convex/lib/agentRun";
import type { RunOutcome } from "@autopr/backend/convex/lib/autopilot";
import { MAX_CREW_THREADS } from "@autopr/backend/convex/lib/pilot";
import { getAssistantRunCost, getAssistantRunUsage } from "@autopr/shared/assistant-message-metadata";
import { threadArtifactsDir } from "@autopr/shared/workspace-artifacts";
import { idempotencyKeys, runs, task, tasks } from "@trigger.dev/sdk";
import type { FunctionReturnType } from "convex/server";
import type { ToolSet, UIMessage } from "ai";
import { Cause, Clock, Duration, Effect, Exit, Fiber, Predicate, Ref, Schedule, Schema, Semaphore, Stream } from "effect";

import { makeAgentTurnDrive } from "#/lib/agent-drive";
import { userModel } from "#/lib/agent-model-server";
import { displayAgentError } from "#/lib/agent-run-issue";
import { agentRunIssueFromError } from "#/lib/agent-run-issue-server";
import { turnTools } from "#/lib/agent-tools-server";
import { type AutopilotRunFinished, releaseAutopilotPublishAs } from "#/lib/autopilot-server";
import { triggerAutopilotAfterRun } from "#/lib/autopilot-trigger";
import { sanitizeStoppedAssistantParts, toUIMessage } from "#/lib/chat-messages";
import { turnRunMetrics } from "#/lib/harness-metrics";
import { requestText, turnContext, workspacePreamble } from "#/lib/harness-prompt";
import { modelListing, stepCost } from "#/lib/model-price-server";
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
import { WorkerRuntime } from "#/trigger/runtime";
import { replySaves } from "#/trigger/reply-saves";
import { AgentStreamError, AgentUIStream, deferToolOutputs } from "#/trigger/streams";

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

const wakeSubagentThreads = ({ userId, organizationId }: AgentTaskOptions, { wake, wakeNow }: RunFinishedFromAgent) =>
  Effect.forEach(wake, (threadId) => Effect.tryPromise(() => triggerSubagentWake({
    threadId,
    authorId: userId,
    ...(organizationId ? { organizationId } : {}),
  }, { now: wakeNow?.includes(threadId) })).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
    Effect.catch((error) => Effect.logError("Failed to wake a thread for its subagent reports", error)),
  ), { discard: true });

type RunFinishedFromAgent = FunctionReturnType<typeof api.threads.markRunFinishedFromAgent>;

const pilotHasNothingToHear = (options: AgentTaskOptions, outcome: RunOutcome, finished: RunFinishedFromAgent) =>
  options.pilot?.role === "pilot" && (outcome === "cancelled" || finished.crewReportsWaiting === false);

const afterRun = (options: AgentTaskOptions, outcome: RunOutcome) => (finished: RunFinishedFromAgent) =>
  continueAutopilot(finished.autopilot).pipe(
    Effect.andThen(pilotHasNothingToHear(options, outcome, finished) ? Effect.void : wakePilot(options)),
    Effect.andThen(wakeSubagentThreads(options, finished)),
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
    Effect.flatMap(afterRun(options, outcome)),
    Effect.catchTag("PersistenceGrantInvalid", () => Effect.void),
  );

function describedFailure(error: unknown): unknown {
  if (error instanceof AgentStreamError) return describedFailure(error.cause);
  return error instanceof ModelError ? describedFailure(error.reason.cause) : error;
}

const recordRunIssue = Effect.fn("recordRunIssue")(function* (options: AgentTaskOptions, error: unknown, run: AgentRunAttempt) {
  const issue = yield* agentRunIssueFromError(describedFailure(error), run.runId, run.attempt);
  return yield* AgentConvex.use((convex) => convex.action(api.threads.recordAgentRunIssueFromAgent, { ...grantArgs(options), issue })).pipe(
    Effect.flatMap(afterRun(options, "failed")),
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
    if (run.attempt === 1) yield* AgentUIStream.use((stream) => stream.append({ type: "start", messageId: options.assistantMessageId }));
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
  readonly mediaType: string;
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
  return { path, mediaType: file.mediaType, ...(inline ? { image: { mediaType: file.mediaType, data: downloaded } } : {}) } satisfies Attachment;
});

const attachmentsDir = (threadId: string) => `${SANDBOX_HOME}/attachments/${threadId}`;

const writeAttachments = Effect.fn("writeAttachments")(function* (session: SandboxSession, options: AgentTaskOptions, files: readonly AgentPromptFile[], resumed: boolean) {
  const prefix = `${attachmentsDir(options.threadId)}/${options.startedAt}`;
  return yield* Effect.forEach(files, (file, index): Effect.Effect<Attachment, AgentTurnFailed | SandboxError> => {
    const name = (file.filename ?? `attachment-${index + 1}`).replace(SAFE_FILE_NAME, "-").slice(-120) || `attachment-${index + 1}`;
    const path = `${prefix}-${index + 1}-${name}`;
    return writeAttachment(session, path, file).pipe(
      Effect.catchIf(() => resumed, (error) => Effect.as(
        Effect.logWarning("Could not fetch an attachment again for the resumed turn", error),
        { path, mediaType: file.mediaType } satisfies Attachment,
      )),
    );
  }, { concurrency: 4 });
});

const GITHUB_TOKEN_SYNC = Duration.minutes(2);

const onServer = <A, E>(effect: Effect.Effect<A, E, ServerServices>) =>
  Effect.flatMap(Effect.service(BoatCredentials), (boat) =>
    Effect.tryPromise(() => ServerRuntime.runPromise(Effect.provideService(effect, BoatCredentials, boat))));

const signInForTurn = (login: SandboxGithubLogin) => holdGithubLogin({
  signIn: onServer(signInSandboxToGithub(login)),
  signOut: onServer(signOutSandboxFromGithub(login)),
  every: GITHUB_TOKEN_SYNC,
});

const PERSIST_EVERY = Duration.seconds(5);
const HAND_OVER_AFTER = Duration.minutes(45);
const MAX_HANDOVERS = 8;
const HISTORY_MESSAGES = 50;
const RUN_STOP_GRACE = Duration.seconds(15);
const LOOP_STOP_GRACE = Duration.seconds(3);
const DRIVE_STOP_GRACE = Duration.seconds(6);

type Resume = NonNullable<AgentTaskPayload["resume"]>;

const handOverTurn = Effect.fn("handOverTurn")(function* (
  payload: AgentTaskPayload,
  runId: string,
  recovery: boolean,
): Effect.fn.Return<"handed-over", AgentTurnFailed | AgentConvexError | PersistenceGrantInvalid, AgentConvex> {
  const { options } = payload;
  const resume: Resume = {
    from: runId,
    handovers: (payload.resume?.handovers ?? 0) + (recovery ? 0 : 1),
    recoveries: (payload.resume?.recoveries ?? 0) + (recovery ? 1 : 0),
  };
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
  yield* Effect.logInfo("Moved the running turn to a new worker").pipe(Effect.annotateLogs({ from: runId, to: next.id, recovery }));
  return "handed-over" as const;
});

const loadConversation = Effect.fn("loadConversation")(function* (options: AgentTaskOptions) {
  const found = yield* AgentConvex.use((convex) =>
    convex.action(api.messages.listThreadFromAgent, { ...grantArgs(options), limit: HISTORY_MESSAGES, replay: true })).pipe(
    Effect.tapError((error) => Effect.logWarning("Could not load the turn's conversation", error)),
    Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis"), while: (error) => error._tag === "AgentConvexError" }),
    Effect.catchTag("AgentConvexError", () => new AgentTurnFailed({
      message: "The conversation could not be loaded, so the turn stopped. Everything already saved is kept. Send a message to continue.",
    })),
  );
  if (!found) return yield* new AgentTurnFailed({ message: "The thread moved on before this turn could load its conversation." });
  const rows = found.messages.map(toUIMessage);
  const current = rows.findIndex((row) => row.id === options.userMessageId);
  const history = (current >= 0 ? rows.slice(0, current) : rows)
    .filter((row) => row.id !== options.userMessageId && row.id !== options.assistantMessageId);
  const assistant = rows.find((row) => row.id === options.assistantMessageId);
  return {
    history,
    older: found.older,
    deferOutputs: found.supportsLiveToolContent === true,
    partial: resumableParts(assistant?.parts ?? []),
    metadata: assistant?.metadata,
  };
});

const today = Effect.map(Clock.currentTimeMillis, (now) => new Date(now).toISOString().slice(0, 10));

const prepareTurn = Effect.fn("prepareAgentTurn")(function* (payload: AgentTaskPayload, runId: string, sandboxId: string) {
  const { options, prompt } = payload;
  const convex = yield* AgentConvex;
  const resumed = payload.resume !== undefined;
  const login = yield* Effect.forkScoped(
    signInForTurn({ sandboxId, holder: runId, userId: options.userId }),
    { startImmediately: true },
  );
  const prepareMachine = Effect.gen(function* () {
    const pilotNote = options.pilot?.role === "pilot" && !resumed
      ? yield* Effect.andThen(Fiber.join(login), pilotBaseNote(
          { authorId: options.userId, organizationId: options.pilot.organizationId },
          { projectId: options.projectId, threadId: options.threadId, name: options.pilot.name },
        ))
      : undefined;
    const session = yield* Sandboxes.use((sandboxes) => sandboxes.session({
      cacheKey: options.sandboxCacheKey,
      sandboxId,
      workDir: options.sandboxWorkDir,
    })).pipe(Effect.retry({ times: 1 }));
    yield* keepSandboxAwake(session.sandbox);
    yield* Effect.forkScoped(convex.action(api.threads.markSandboxAwakeFromAgent, grantArgs(options)).pipe(
      Effect.catch((error) => Effect.logWarning("Could not record that the sandbox is awake", error)),
    ));
    const drive = yield* makeAgentTurnDrive(grantArgs(options));
    const [machine, attachments] = yield* Effect.all([
      prepareTurnMachine(session, resumed ? "resumed" : { threadId: options.threadId, label: prompt.text }, drive.load, Fiber.join(login)),
      writeAttachments(session, options, prompt.files, resumed),
    ], { concurrency: "unbounded" });
    return { pilotNote, session, drive, machine, attachments };
  });
  const [{ pilotNote, session, drive, machine, attachments }, selected, stored, listing] = yield* Effect.all([
    prepareMachine,
    userModel(options.userId, {
      provider: options.model.provider,
      chatGPTSessionId: options.model.chatGPTSessionId,
      model: options.model.modelId,
      reasoningEffort: options.model.reasoningEffort,
      cacheKey: options.threadId,
    }),
    loadConversation(options),
    modelListing(options.model.provider, options.model.modelId),
  ], { concurrency: "unbounded" });
  const github = githubTurnContext(yield* Fiber.join(login));
  yield* Effect.forkScoped(drive.recordSkills(machine.skills));
  const savingDrive = yield* Semaphore.make(1);
  const saveDrive = (options?: { readonly keepDeleted: boolean }) =>
    (machine.drive ? drive.save(machine.drive, options) : Effect.succeed(true)).pipe(savingDrive.withPermits(1));
  const { inputLimit } = listing;
  const price = options.model.chatGPTSessionId ? undefined : listing.price;
  const storedUsage = getAssistantRunUsage(stored.metadata);
  const storedCost = storedUsage ? getAssistantRunCost(stored.metadata)?.total : 0;
  const spent = yield* Ref.make(price ? storedCost : undefined);
  const model: HarnessModel = {
    ...selected,
    inputLimit,
    ...(price ? { onUsage: (usage) => Ref.update(spent, (cost) => cost === undefined ? undefined : cost + stepCost(price, usage)) } : {}),
  };
  const tools: ToolSet = {
    ...(yield* machineTools(session, options.subagent?.placement === "shared" ? "read" : "write", model)),
    ...(yield* turnTools({
      grant: grantArgs(options),
      projectId: options.projectId,
      userId: options.userId,
      organizationId: options.organizationId,
      sandboxId,
      modelId: options.model.modelId,
      subagents: options.canStartSubagents ? { path: options.subagent?.path } : undefined,
      pilot: options.pilot?.role === "pilot" ? options.pilot : undefined,
      saveDrive: saveDrive(),
    })),
  };
  const context = turnContext({
    sideThread: options.sideThread,
    notes: [
      options.mainThreadNote,
      options.machineContext,
      options.gitConventionsNote,
      github,
      options.pullRequestCi ? formatPullRequestCiContext(options.pullRequestCi) : undefined,
      pilotNote,
      options.pilot?.roster,
    ],
    machine,
    olderMessages: stored.older,
    today: yield* today,
  });
  const conversation = buildConversation({
    preamble: workspacePreamble({
      workDir: options.sandboxWorkDir,
      repository: options.repository,
      branch: options.repoBranch,
      baseBranch: options.repoBaseBranch,
      machine,
      artifactsDir: `${options.sandboxWorkDir}/${threadArtifactsDir(options.threadId)}`,
      attachmentsDir: attachmentsDir(options.threadId),
    }),
    history: stored.history,
    request: {
      text: requestText(prompt.text, attachments),
      context,
      files: attachments.flatMap(({ image }) => image ? [{ type: "file" as const, mediaType: image.mediaType, data: image.data }] : []),
    },
    partial: stored.partial,
    questionOptions: model.questionOptions,
    historyOptions: model.historyOptions,
  });
  const instructions = harnessSystemPrompt({
    toolNames: Object.keys(tools),
    family: model.family,
    rules: [
      options.pilot
        ? pilotInstructions({ role: options.pilot.role, name: options.pilot.name, threadId: options.threadId, maxCrewThreads: MAX_CREW_THREADS })
        : undefined,
      options.subagent
        ? subagentInstructions({ path: options.subagent.path, placement: options.subagent.placement, canSpawn: options.canStartSubagents })
        : undefined,
    ].filter(Boolean).join("\n\n") || undefined,
  });
  return { model, tools, conversation, context, instructions, saveDrive, spent, partial: stored.partial, storedUsage, deferOutputs: stored.deferOutputs };
});

type PreparedTurn = Effect.Success<ReturnType<typeof prepareTurn>>;

const tokenTotals = Effect.fnUntraced(function* (prepared: PreparedTurn, usage: LoopUsage) {
  const stored = prepared.storedUsage;
  const cost = yield* Ref.get(prepared.spent);
  const inputTokens = (stored?.inputTokens ?? 0) + usage.inputTokens;
  const outputTokens = (stored?.outputTokens ?? 0) + usage.outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedInputTokens: (stored?.cachedInputTokens ?? 0) + usage.cachedInputTokens,
    cacheWriteTokens: (stored?.cacheWriteTokens ?? 0) + usage.cacheWriteTokens,
    ...(cost === undefined ? {} : { cost: { total: cost } }),
  };
});

const contextUsage = (prepared: PreparedTurn, usage: LoopUsage) =>
  ({ totalTokens: usage.contextTokens, limit: contextLimit(prepared.model) });

const finishedRun = (options: AgentTaskOptions, completedAt: number) => ({
  startedAt: options.startedAt,
  completedAt,
  durationSeconds: Math.max(0, Math.round((completedAt - options.startedAt) / 1_000)),
});

const runTurn = Effect.fn("runAgentTurn")(function* (options: AgentTaskOptions, prepared: PreparedTurn, stopAt: number) {
  const convex = yield* AgentConvex;
  const stream = yield* AgentUIStream;
  const turn = yield* startAgentLoop({
    model: prepared.model,
    instructions: prepared.instructions,
    conversation: prepared.conversation,
    context: prepared.context,
    tools: prepared.tools,
    partial: prepared.partial,
    stopAt,
    describeError: displayAgentError,
  });
  const { recorder } = turn;
  const tokens = Effect.flatMap(turn.usage, (usage) => tokenTotals(prepared, usage));
  const saveReply = replySaves();
  const save = (parts: UIMessage["parts"], metadata: unknown, extra: { metrics?: ReturnType<typeof turnRunMetrics> } = {}) =>
    saveReply(parts, (slice) => convex.action(api.messages.patchAssistantFromAgent, { ...grantArgs(options), ...slice, metadata, ...extra }))
      .pipe(Effect.uninterruptible);

  let saved: string | undefined;
  const saveProgress = Effect.gen(function* () {
    const usage = yield* tokens;
    const current = `${recorder.version}:${usage.cost?.total ?? 0}`;
    if (current === saved) return;
    yield* save(recorder.parts, { usage, run: { startedAt: options.startedAt } });
    saved = current;
  }).pipe(Effect.catch((error) => Effect.logWarning("Could not save the turn's progress", error)));
  const saving = yield* Effect.forkScoped(Effect.repeat(Effect.andThen(Effect.sleep(PERSIST_EVERY), saveProgress), Schedule.forever));

  const saveStopped = Effect.gen(function* () {
    yield* turn.stop.pipe(Effect.interruptible, Effect.timeout(LOOP_STOP_GRACE), Effect.ignore);
    yield* Fiber.interrupt(saving);
    const saveStoppedReply = Effect.gen(function* () {
      yield* save(sanitizeStoppedAssistantParts(recorder.parts), {
        usage: yield* tokens,
        contextUsage: contextUsage(prepared, yield* turn.usage),
        run: finishedRun(options, yield* Clock.currentTimeMillis),
      });
    }).pipe(Effect.ignore);
    const saveWrittenDriveFiles = prepared.saveDrive({ keepDeleted: true }).pipe(
      Effect.interruptible,
      Effect.timeout(DRIVE_STOP_GRACE),
      Effect.ignore,
    );
    yield* Effect.all([saveStoppedReply, saveWrittenDriveFiles], { concurrency: "unbounded", discard: true });
  }).pipe(Effect.timeout("10 seconds"), Effect.ignore);

  const deferredSource = { threadId: options.threadId, messageId: options.assistantMessageId };
  const chunks = Stream.toReadableStream(Stream.prepend(turn.stream, replayChunks(prepared.partial)));
  const lost = yield* stream.pipe(prepared.deferOutputs ? chunks.pipeThrough(deferToolOutputs(deferredSource)) : chunks).pipe(
    Effect.as(undefined),
    Effect.catchIf((error) => !isAbortError(error), (error) => Effect.succeed(error)),
    Effect.onInterrupt(() => saveStopped),
  );
  if (lost) yield* turn.stop;
  yield* Fiber.interrupt(saving);
  const end = lost
    ? { status: "lost" as const, error: lost }
    : yield* turn.end.pipe(Effect.catchCause((cause) => Effect.succeed({ status: "failed" as const, error: Cause.squash(cause) })));
  return { end, recorder, usage: yield* turn.usage, save };
});

export const streamAgentTurn = Effect.fn("streamAgentTurn")(function* (payload: AgentTaskPayload, runId: string) {
  const { options } = payload;
  const convex = yield* AgentConvex;
  const sandboxId = options.sandboxId;
  if (!sandboxId) return yield* new AgentTurnFailed({ message: "This thread has no machine to run on." });
  const stopAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(HAND_OVER_AFTER);
  if (payload.resume) {
    const claimed = yield* convex.action(api.threads.handOverRunFromAgent, { ...grantArgs(options), fromRunId: payload.resume.from, toRunId: runId });
    if (!claimed) {
      yield* Effect.logInfo("The turn ended before this worker could continue it").pipe(Effect.annotateLogs({ from: payload.resume.from, runId }));
      return "handed-over" as const;
    }
  } else {
    const owned = yield* convex.action(api.threads.markTaskTurnStartedFromAgent, { ...grantArgs(options), runId, sandboxId });
    if (owned === false) {
      yield* Effect.logInfo("Another turn took the thread before this worker started").pipe(Effect.annotateLogs({ runId }));
      return "handed-over" as const;
    }
  }
  const prepared = yield* prepareTurn(payload, runId, sandboxId);
  const { end, recorder, usage, save } = yield* runTurn(options, prepared, stopAt);
  const completedAt = yield* Clock.currentTimeMillis;
  const tokens = yield* tokenTotals(prepared, usage);
  if (end.status === "out-of-time" || end.status === "lost") {
    const lost = end.status === "lost";
    if (lost) yield* Effect.logWarning("The worker lost the turn's stream; moving the turn to a new worker", end.error);
    yield* save(lost ? resumableParts(recorder.parts) : recorder.parts, { usage: tokens, run: { startedAt: options.startedAt } });
    return yield* handOverTurn(payload, runId, lost);
  }
  const metadata = { usage: tokens, contextUsage: contextUsage(prepared, usage), run: finishedRun(options, completedAt) };
  const parts = sanitizeStoppedAssistantParts(recorder.parts);
  yield* save(parts, metadata, {
    metrics: turnRunMetrics(options, parts, { durationMs: completedAt - options.startedAt, ...tokens }),
  });
  yield* prepared.saveDrive();
  yield* AgentUIStream.use((stream) => stream.append({ type: "finish", messageMetadata: metadata }));
  return end.status === "failed" ? { status: "failed", error: end.error } satisfies TurnOutcome : { status: "finished" } satisfies TurnOutcome;
}, Effect.scoped);

const finishCancelledRun = (options: AgentTaskOptions, runId: string) =>
  Effect.all([
    closeStream("Failed to close cancelled assistant stream"),
    markRunFinished(options, runId, "cancelled").pipe(
      Effect.catch((error) => Effect.logError("Failed to mark cancelled agent run as finished", error)),
    ),
  ], { concurrency: "unbounded", discard: true });

const continueCrashedTurn = Effect.fn("continueCrashedTurn")(function* (payload: AgentTaskPayload, runId: string) {
  const { options } = payload;
  const claim = AgentConvex.use((convex) => convex.action(api.threads.handOverRunFromAgent, {
    ...grantArgs(options),
    fromRunId: payload.resume?.from ?? runId,
    toRunId: runId,
  }));
  const claimed = yield* claim.pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("500 millis"), while: (error) => error._tag === "AgentConvexError" }),
  );
  if (claimed) return yield* handOverTurn(payload, runId, true);
  const current = yield* AgentConvex.use((convex) =>
    convex.action(api.threads.markTaskTurnStartedFromAgent, { ...grantArgs(options), runId }));
  if (!current) return "handed-over" as const;
  if (yield* claim) {
    return yield* new AgentTurnFailed({ message: "The agent's worker stopped before this turn could start. Send your message again." });
  }
  yield* finishCancelledRun(options, runId);
  return "handed-over" as const;
}, Effect.catchTag("PersistenceGrantInvalid", () => Effect.succeed("handed-over" as const)));

const attemptOf = (ctx: { run: { id: string }; attempt: { number: number } }): AgentRunAttempt =>
  ({ runId: ctx.run.id, attempt: ctx.attempt.number });

export const agentTask = task<typeof AGENT_TASK_ID, AgentTaskPayload, { ok: true }>({
  id: AGENT_TASK_ID,
  machine: "small-1x",
  retry: {
    maxAttempts: 3,
    outOfMemory: { machine: "small-2x" },
  },
  catchError: () => ({ skipRetrying: true }),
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
      ctx.attempt.number === 1
        ? streamAgentTurn(payload, ctx.run.id).pipe(withAgentBoat(grantArgs(payload.options)))
        : continueCrashedTurn(payload, ctx.run.id),
    ).pipe(
      Effect.as({ ok: true as const }),
    ),
    { signal },
  ),
});
