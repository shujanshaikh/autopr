import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  buildConversation,
  contextLimit,
  guardTools,
  harnessSystemPrompt,
  machineTools,
  ModelError,
  prepareTurnMachine,
  requestText,
  startAgentLoop,
  turnContext,
  workspacePreamble,
  type AgentTurn,
  type HarnessModel,
  type LoopUsage,
} from "@autopr/agent";
import type { AgentProvider, ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { agentGitConventionsNote } from "@autopr/runner/git-conventions";
import { modelListing, stepCost } from "@autopr/runner/model-prices";
import { providerModel } from "@autopr/runner/models";
import { displayAgentError } from "@autopr/shared/agent-error";
import { sanitizeStoppedAssistantParts } from "@autopr/shared/assistant-parts";
import type { UIMessage, UIMessageChunk } from "ai";
import { Cause, Clock, Effect, Exit, Fiber, Ref, Schedule, Schema, Stream } from "effect";

import { Accounts } from "./accounts";
import { Approvals } from "./approvals";
import { Computer } from "./computer";
import { describePermissions, type Place } from "./policy";
import type { Message, Thread } from "./records";
import type { RunLog } from "./run-log";
import { Store } from "./store";

export class AttachmentProblem extends Schema.TaggedError<AttachmentProblem>()("AttachmentProblem", { message: Schema.String }) {}

export interface TurnRequest {
  readonly runId: string;
  readonly assistantMessageId: string;
  readonly startedAt: number;
  readonly user: Message;
  readonly provider: AgentProvider;
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort | undefined;
}

type FilePart = Extract<UIMessage["parts"][number], { type: "file" }>;

const SAVE_EVERY = "2 seconds";
const STOP_GRACE = "3 seconds";
const MAX_INLINE_IMAGE_BYTES = 4 * 1_024 * 1_024;
const UNSAFE_IN_NAMES = /[^A-Za-z0-9._-]+/g;

export const messageText = (parts: UIMessage["parts"]) =>
  parts.flatMap((part) => part.type === "text" ? [part.text.trim()] : []).filter(Boolean).join("\n\n");

const receive = Effect.fnUntraced(function* (folder: string, file: FilePart, index: number) {
  const name = (file.filename ?? `attachment-${index + 1}`).replace(UNSAFE_IN_NAMES, "-").slice(-120) || `attachment-${index + 1}`;
  const path = join(folder, `${index + 1}-${name}`);
  return yield* Effect.tryPromise({
    try: async (signal) => {
      await mkdir(folder, { recursive: true });
      if (file.url.startsWith("file:")) {
        await copyFile(fileURLToPath(file.url), path);
      } else {
        const response = await fetch(file.url, { signal });
        if (!response.ok) throw new Error(`the server answered ${response.status}`);
        await writeFile(path, new Uint8Array(await response.arrayBuffer()));
      }
      const data = file.mediaType.startsWith("image/") ? new Uint8Array(await readFile(path)) : undefined;
      return { path, mediaType: file.mediaType, data: data && data.byteLength <= MAX_INLINE_IMAGE_BYTES ? data : undefined };
    },
    catch: (cause) => new AttachmentProblem({
      message: `Could not read ${file.filename ?? "an attachment"}: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  });
});

const prepare = Effect.fn("prepareLocalTurn")(function* (thread: Thread, request: TurnRequest) {
  const { threadId, workDir } = thread;
  const store = yield* Store;
  const computer = yield* Computer;
  const accounts = yield* Accounts;
  const approvals = yield* Approvals;
  const project = yield* store.project(thread.projectId);
  const session = yield* computer.open(threadId, workDir);
  const host = yield* computer.host;
  const key = yield* accounts.key(request.provider);
  const text = messageText(request.user.parts);
  const artifactsDir = store.artifactsDir(threadId);
  const attachmentsDir = join(store.dataDir, "threads", basename(threadId), "attachments");
  const files = request.user.parts.filter((part): part is FilePart => part.type === "file");
  const [machine, listing, attachments, history, now] = yield* Effect.all([
    prepareTurnMachine(session, { threadId, label: text }),
    modelListing(request.provider, request.model),
    Effect.forEach(files, (file, index) => receive(join(attachmentsDir, request.user.messageId.replace(UNSAFE_IN_NAMES, "-")), file, index), { concurrency: 4 }),
    store.messages(threadId),
    Clock.currentTimeMillis,
  ], { concurrency: "unbounded" });
  if (files.length > 0) {
    const kept = new Map(files.map((file, index) => [file, attachments[index]?.path]));
    const parts = request.user.parts.map((part) => {
      const path = part.type === "file" ? kept.get(part) : undefined;
      return path ? { ...part, url: pathToFileURL(path).href } : part;
    });
    yield* store.putMessage(threadId, { ...request.user, parts });
  }
  const spent = yield* Ref.make(listing.price ? 0 : undefined);
  const { price, inputLimit } = listing;
  const model: HarnessModel = {
    ...providerModel({ provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort, cacheKey: threadId }, key),
    inputLimit,
    ...(price ? { onUsage: (usage) => Ref.update(spent, (cost) => cost === undefined ? undefined : cost + stepCost(price, usage)) } : {}),
  };
  const place: Place = { host, workDir, ownDirs: [session.local?.outputDir ?? "", artifactsDir, attachmentsDir].filter(Boolean) };
  const tools = guardTools(yield* machineTools(session, "write", model), yield* approvals.guard(threadId, place));
  const context = turnContext({
    notes: [agentGitConventionsNote(accounts.conventions())],
    machine,
    olderMessages: false,
    today: new Date(now).toISOString().slice(0, 10),
  });
  const conversation = buildConversation({
    preamble: workspacePreamble({
      workDir,
      plainFolder: !project.git,
      repository: project.repository,
      branch: thread.featureBranch,
      baseBranch: thread.baseBranch,
      machine,
      artifactsDir,
      attachmentsDir,
    }),
    history: history
      .filter(({ messageId }) => messageId !== request.user.messageId && messageId !== request.assistantMessageId)
      .map(({ messageId, role, parts }) => ({ id: messageId, role, parts })),
    request: {
      text: requestText(text, attachments),
      context,
      files: attachments.flatMap(({ data, mediaType }) => data ? [{ type: "file" as const, mediaType, data }] : []),
    },
    partial: [],
    historyOptions: model.historyOptions,
  });
  const instructions = harnessSystemPrompt({
    toolNames: Object.keys(tools),
    family: model.family,
    computer: { os: computer.os, permissions: describePermissions(thread.permissionMode) },
  });
  return { model, tools, conversation, context, instructions, spent };
});

type Prepared = Effect.Success<ReturnType<typeof prepare>>;

const totals = Effect.fnUntraced(function* ({ spent }: Prepared, usage: LoopUsage) {
  const cost = yield* Ref.get(spent);
  const { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens } = usage;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    ...(cost === undefined ? {} : { cost: { total: cost } }),
  };
});

const reasonOf = (error: unknown): unknown => error instanceof ModelError ? reasonOf(error.reason.cause) : error;

export const problemOf = (cause: Cause.Cause<unknown>) => displayAgentError(reasonOf(Cause.squash(cause)));

export const runTurn = Effect.fn("runLocalTurn")(function* (thread: Thread, request: TurnRequest, log: RunLog) {
  const { threadId } = thread;
  const { startedAt } = request;
  const store = yield* Store;
  const createdAt = Math.max(startedAt, request.user.createdAt + 1);
  const save = (parts: UIMessage["parts"], metadata: unknown, announce: boolean) =>
    store.putMessage(threadId, { messageId: request.assistantMessageId, role: "assistant", parts: [...parts], metadata, createdAt }, announce);
  const emit = (chunk: UIMessageChunk) => Effect.sync(() => log.add(chunk));

  yield* emit({ type: "start", messageId: request.assistantMessageId });
  yield* save([], { run: { startedAt } }, true);

  let current: { readonly prepared: Prepared; readonly turn: AgentTurn } | undefined;
  const finish = Effect.gen(function* () {
    const completedAt = yield* Clock.currentTimeMillis;
    const run = { startedAt, completedAt, durationSeconds: Math.max(0, Math.round((completedAt - startedAt) / 1_000)) };
    const used = current ? yield* current.turn.usage : undefined;
    const metadata = current && used
      ? {
          usage: yield* totals(current.prepared, used),
          contextUsage: { totalTokens: used.contextTokens, limit: contextLimit(current.prepared.model) },
          run,
        }
      : { run };
    yield* save(sanitizeStoppedAssistantParts(current?.turn.recorder.parts ?? []), metadata, true);
    yield* emit({ type: "message-metadata", messageMetadata: metadata });
  });

  const work = Effect.gen(function* () {
    const prepared = yield* prepare(thread, request);
    const turn = yield* startAgentLoop({
      model: prepared.model,
      instructions: prepared.instructions,
      conversation: prepared.conversation,
      context: prepared.context,
      tools: prepared.tools,
      describeError: displayAgentError,
    });
    current = { prepared, turn };
    let saved = -1;
    const progress = Effect.gen(function* () {
      if (turn.recorder.version === saved) return;
      const { version } = turn.recorder;
      yield* save(turn.recorder.parts, { usage: yield* totals(prepared, yield* turn.usage), run: { startedAt } }, false);
      saved = version;
    }).pipe(Effect.catch((error) => Effect.logWarning("Could not save the turn's progress", error)));
    const saving = yield* Effect.forkScoped(Effect.repeat(Effect.andThen(Effect.sleep(SAVE_EVERY), progress), Schedule.forever));
    yield* Stream.runForEach(turn.stream, emit);
    yield* Fiber.interrupt(saving);
    yield* turn.end;
  });

  return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    const ended = yield* Effect.exit(restore(work));
    if (Exit.isFailure(ended) && current) {
      yield* current.turn.stop.pipe(Effect.interruptible, Effect.timeout(STOP_GRACE), Effect.ignore);
    }
    yield* finish;
    return yield* ended;
  }));
}, Effect.scoped);
