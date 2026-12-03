import "@tanstack/react-start/server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

import {
  applyForkChanges,
  crewMcpTools,
  describeChanges,
  forkWorkspace,
  harnessEvents,
  harnessMessageParts,
  harnessPromptStatus,
  HarnessTurn,
  mcpTool,
  promptHarness,
  type McpTool,
} from "@autopr/agent";
import { Sandboxes } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { storedAgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Clock, Effect, Option, Schema, Semaphore, Stream } from "effect";
import type { HttpServerRequest } from "effect/http";

import { asOwner } from "#/lib/autopilot-server";
import { ConvexServer } from "#/lib/convex-server";
import { makeCrewPort } from "#/lib/pilot-server";
import { harnessEnv, harnessesWithKeys, readHarnessKeys } from "#/lib/harness-keys-server";
import { crewTranscript } from "#/lib/pilot-report";
import { ServerRuntime, type ServerServices } from "#/lib/server-runtime";

export interface McpThread {
  readonly threadId: string;
  readonly projectId: string;
  readonly authorId: string;
  readonly title: string;
  readonly sandboxId: string;
  readonly worktreePath: string;
  readonly agentProvider?: string | undefined;
  readonly agentModel?: string | undefined;
  readonly organizationId?: string | undefined;
  readonly pilot: boolean;
  readonly subAgentsEnabled: boolean;
}

export class McpToolError extends Schema.TaggedError<McpToolError>()("McpToolError", {
  message: Schema.String,
}) {}

const ThreadReadInput = Schema.Struct({
  threadId: Schema.optional(Schema.String.annotate({
    description: "The thread to read: the thread that owns this machine (the default) or one of its side threads.",
  })),
  messages: Schema.Finite.annotate({ description: "How many messages to read (1-20, default 10). Long messages are shortened unless you read one message at a time." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
  skip: Schema.Finite.annotate({ description: "How many of the latest messages to skip, to page back through older history (default 0)." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
});

const DelegateInput = Schema.Struct({
  description: Schema.String.annotate({ description: "A short, specific label for the task." }),
  prompt: Schema.String.annotate({
    description: "A self-contained prompt with the context, the expected result, and for writers a file scope that does not overlap other tasks.",
  }),
  access: Schema.Literals(["read", "write"]).annotate({
    description: "read (default): investigate this machine's workspace without editing it. write: make changes on a copy of this machine at the current HEAD; task_wait applies them to this workspace.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("read"))),
});

const WaitInput = Schema.Struct({
  taskId: Schema.String.annotate({ description: "The ID delegate_task returned." }),
  seconds: Schema.Finite.annotate({ description: "How long to wait for the task to finish (1-45, default 40)." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(40))),
});

const TaskClaim = Schema.Struct({
  sandboxId: Schema.String,
  promptId: Schema.String,
  head: Schema.optional(Schema.String),
});

const ACCESS_RULES = {
  read: "You are a read-only helper sharing another agent's machine. Investigate only; do not create, edit, move or delete files, change Git state, or install anything. Report your findings with file paths.",
  write: "You are a helper working on your own copy of another agent's machine. Make only the requested change, stay within the stated file scope, and leave it uncommitted; it is applied to the other agent's workspace when you finish. Report the changed files and how you checked them.",
};

const applyingPatches = Semaphore.makeUnsafe(1);

const taskSigningKey = (threadId: string) => {
  const secret = process.env.AUTOPR_SERVER_JWT_PRIVATE_KEY?.trim();
  return secret
    ? Effect.succeed(`${secret}\0${threadId}`)
    : Effect.fail(new McpToolError({ message: "Set AUTOPR_SERVER_JWT_PRIVATE_KEY to delegate tasks." }));
};

function sign(key: string, payload: string) {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

function encodeTask(key: string, claim: typeof TaskClaim.Type) {
  const payload = Buffer.from(JSON.stringify(claim)).toString("base64url");
  return `${payload}.${sign(key, payload)}`;
}

function decodeTask(key: string, taskId: string) {
  const [payload = "", signature = ""] = taskId.trim().split(".");
  const expected = Buffer.from(sign(key, payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return Option.none();
  return Schema.decodeUnknownOption(Schema.fromJsonString(TaskClaim))(Buffer.from(payload, "base64url").toString("utf8"));
}

const SETTLED = new Set(["finished", "failed", "interrupted"]);
const isDone = (run: { status: string; done?: boolean | undefined }) => run.done ?? SETTLED.has(run.status);

const lastReply = (turn: HarnessTurn) =>
  harnessMessageParts(turn.parts(true)).flatMap((part) => part.type === "text" ? [part.text] : []).at(-1) ?? "";

export function threadHistory(heading: string, rows: Parameters<typeof crewTranscript>[0], messages: number, skip: number) {
  const skipped = Math.min(rows.length, Math.max(0, Math.floor(skip)));
  const page = rows.slice(0, rows.length - skipped);
  const shown = Math.min(page.length, 20, Math.max(1, Math.floor(messages)));
  const older = page.length - shown;
  return [
    `${heading}: ${rows.length} messages, showing ${shown} that end ${skipped} before the latest.`,
    crewTranscript(page, messages),
    older > 0 ? `${older} older messages remain; call thread_read with skip ${skipped + shown} to read them.` : undefined,
  ].filter(Boolean).join("\n\n");
}

export function threadMcpTools(thread: McpThread): McpTool[] {
  const owner = { authorId: thread.authorId, organizationId: thread.organizationId };
  const run = <A>(fallback: string, effect: Effect.Effect<A, unknown, ServerServices | HttpServerRequest.HttpServerRequest>) => Effect.tryPromise({
    try: (signal) => ServerRuntime.runPromise(effect.pipe(asOwner(owner)), { signal }),
    catch: (cause) => new McpToolError({ message: cause instanceof Error && cause.message ? `${fallback} ${cause.message}` : fallback }),
  });
  const machine = Sandboxes.use((sandboxes) => sandboxes.session({ sandboxId: thread.sandboxId, workDir: thread.worktreePath }));
  const savedHarness = storedAgentProvider(thread.agentProvider);

  const threadRead = mcpTool(
    "thread_read",
    "Read the Autopr thread's conversation as the user sees it: their messages and the replies, newest last. Page back through older history with skip. Use it when this conversation started without the thread's earlier history, or to read the main thread from a side thread.",
    ThreadReadInput,
    ({ threadId, messages, skip }) => run("Could not read the thread.", Effect.gen(function* () {
      const convex = yield* ConvexServer;
      const target = yield* convex.query(api.threads.get, { threadId: threadId ?? thread.threadId });
      if (!target || (target.threadId !== thread.threadId && target.parentThreadId !== thread.threadId)) {
        return `There is no thread ${threadId} on this machine. Leave threadId out to read this machine's thread.`;
      }
      const rows = yield* convex.action(api.messages.listByThreadHydrated, { threadId: target.threadId });
      return threadHistory(`Thread "${target.title}" (${target.threadId})`, rows, messages, skip);
    })),
  );

  const delegateTask = mcpTool(
    "delegate_task",
    "Start a bounded subtask on another agent and return a task ID right away; call task_wait to get the result. Use access write for changes: they are made on a copy of this machine at the current HEAD (uncommitted work is not there) and applied here by task_wait. Start independent tasks together and give writers disjoint file scopes.",
    DelegateInput,
    ({ description, prompt, access }) => run("Could not start the task.", Effect.gen(function* () {
      const signingKey = yield* taskSigningKey(thread.threadId);
      const parent = yield* machine;
      const keys = yield* readHarnessKeys(thread.authorId);
      const fork = access === "write" ? yield* forkWorkspace(parent, harnessEnv(keys)) : undefined;
      const sandboxId = fork?.session.sandbox.id ?? thread.sandboxId;
      const posted = yield* promptHarness(sandboxId, {
        provider: savedHarness ?? harnessesWithKeys(keys)[0] ?? "claude-code",
        model: savedHarness ? thread.agentModel : undefined,
        prompt: `${ACCESS_RULES[access]}\nWork in ${thread.worktreePath}.\n\nTask: ${description}\n\n${prompt}`,
      }).pipe(Effect.onError(() => fork ? Sandboxes.use((sandboxes) => sandboxes.delete(sandboxId)).pipe(Effect.ignore) : Effect.void));
      const taskId = encodeTask(signingKey, { sandboxId, promptId: posted.promptId, ...(fork ? { head: fork.head } : {}) });
      return `Started "${description}" as task ${taskId}. Call task_wait with this ID to get its result.`;
    })),
  );

  const taskWait = mcpTool(
    "task_wait",
    "Wait for a task that delegate_task started and return its result. Changes from a write task are applied to this workspace once, when it finishes.",
    WaitInput,
    ({ taskId, seconds }) => run("Could not check the task.", Effect.gen(function* () {
      const claim = decodeTask(yield* taskSigningKey(thread.threadId), taskId);
      if (Option.isNone(claim)) return "That is not a task ID from this machine.";
      const { sandboxId, promptId, head } = claim.value;
      const deadline = (yield* Clock.currentTimeMillis) + Math.min(45, Math.max(1, seconds)) * 1_000;
      let status = yield* harnessPromptStatus(sandboxId, promptId);
      while (!isDone(status) && (yield* Clock.currentTimeMillis) < deadline) {
        yield* Effect.sleep("3 seconds");
        status = yield* harnessPromptStatus(sandboxId, promptId);
      }
      if (!isDone(status)) return `Task ${taskId} is still running. Call task_wait again.`;
      const sandboxes = yield* Sandboxes;
      const discarded = head !== undefined && status.status !== "finished";
      const turn = new HarnessTurn();
      yield* harnessEvents(sandboxId, promptId).pipe(
        Stream.runForEach((line) => Effect.sync(() => void turn.apply(line))),
        Effect.timeout("30 seconds"),
        Effect.catch((error) => Effect.logWarning("Could not read the task's reply", error)),
        Effect.ensuring(discarded ? sandboxes.delete(sandboxId).pipe(Effect.ignore) : Effect.void),
      );
      const reply = turn.outcome?.status === "failed"
        ? `The task failed: ${turn.outcome.error ?? "no reason given"}`
        : lastReply(turn) || "The task finished without a reply.";
      if (head === undefined) return `Task finished (${status.status}).\n\n${reply}`;
      if (discarded) return `Task ended (${status.status}); its partial changes were discarded.\n\n${reply}`;
      const fork = yield* Effect.option(sandboxes.session({ sandboxId, workDir: thread.worktreePath }));
      if (Option.isNone(fork)) return `Task finished (${status.status}); its changes were already collected.\n\n${reply}`;
      const changes = yield* applyForkChanges(yield* machine, fork.value, head, applyingPatches);
      yield* sandboxes.delete(sandboxId).pipe(Effect.ignore);
      return [`Task finished (${status.status}).`, describeChanges(changes), reply].filter(Boolean).join("\n\n");
    })),
  );

  return [
    threadRead,
    ...(thread.subAgentsEnabled ? [delegateTask, taskWait] : []),
    ...(thread.pilot
      ? crewMcpTools(makeCrewPort(owner, { projectId: thread.projectId, threadId: thread.threadId, name: thread.title }, Effect.succeed(false)))
      : []),
  ];
}
