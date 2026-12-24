import { isReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { generateThreadNames, normalizeGeneratedThreadTitle } from "@autopr/runner/git-text";
import type { UIMessage } from "ai";
import { Cause, Clock, Context, Effect, Exit, FiberMap, Layer, Schema } from "effect";

import { Accounts } from "./accounts";
import { Approvals } from "./approvals";
import { Computer } from "./computer";
import { Git } from "./git";
import { Models } from "./models";
import { PERMISSION_MODES } from "./policy";
import { LOCAL_ID, MessageRecord, type Message, type Project, type Thread } from "./records";
import { RunLog } from "./run-log";
import { Store } from "./store";
import { messageText, problemOf, runTurn, type TurnRequest } from "./turn";

export class ThreadBusy extends Schema.TaggedError<ThreadBusy>()("ThreadBusy", { message: Schema.String }) {}

const Text = Schema.optional(Schema.NullOr(Schema.String));

export const NewThread = Schema.Struct({
  projectId: Schema.String,
  title: Schema.optional(Schema.String),
  baseBranch: Text,
  place: Schema.optional(Schema.Literals(["folder", "worktree"])),
  permissionMode: Schema.optional(Schema.Literals(PERMISSION_MODES)),
  agentProvider: Text,
  agentModel: Text,
  agentReasoningEffort: Text,
});

export const Send = Schema.Struct({
  message: Schema.Struct({
    id: Schema.String,
    role: Schema.Literal("user"),
    parts: MessageRecord.fields.parts,
  }),
  provider: Text,
  model: Text,
  reasoningEffort: Text,
});

const LOG_KEPT_FOR = "1 minute";
const CLOSED = "Autopr closed while this turn was running. Send a message to continue.";

export const newId = () => `${LOCAL_ID}${crypto.randomUUID().replaceAll("-", "")}`;

const makeThreads = Effect.gen(function* () {
  const store = yield* Store;
  const git = yield* Git;
  const models = yield* Models;
  const accounts = yield* Accounts;
  const approvals = yield* Approvals;
  const computer = yield* Computer;
  const services = yield* Effect.context<Store | Computer | Accounts | Approvals>();
  const logs = new Map<string, RunLog>();
  let closing = false;
  const forgetting = yield* FiberMap.make<string>();
  const running = yield* FiberMap.make<string>();
  yield* Effect.addFinalizer(() => Effect.sync(() => {
    closing = true;
  }));

  const settle = Effect.fnUntraced(function* (threadId: string, runId: string, exit: Exit.Exit<unknown, unknown>) {
    const now = yield* Clock.currentTimeMillis;
    const issue = (message: string) => ({ outcome: "failed" as const, issue: { runId, message, occurredAt: now } });
    const stopped = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause);
    const lastRun: Thread["lastRun"] = Exit.isSuccess(exit)
      ? { outcome: "succeeded" }
      : stopped ? closing ? issue(CLOSED) : { outcome: "cancelled" } : issue(problemOf(exit.cause));
    if (Exit.isFailure(exit) && !stopped) yield* Effect.logError("A turn failed", exit.cause);
    yield* store.changeThread(threadId, () => ({
      run: undefined,
      lastRun,
      updatedAt: now,
      gitStatusInvalidatedAt: now,
      ...(stopped ? {} : { unreadAt: now }),
    }));
  });

  const start = Effect.fnUntraced(function* (thread: Thread, request: TurnRequest) {
    const { threadId } = thread;
    const log = new RunLog(request.runId);
    logs.set(threadId, log);
    yield* FiberMap.run(running, threadId, runTurn(thread, request, log).pipe(
      Effect.provideContext(services),
      Effect.onExit((exit) => settle(threadId, request.runId, exit).pipe(
        Effect.catch((error) => Effect.logError("Could not record the end of a turn", error)),
        Effect.andThen(Effect.sync(() => {
          log.add({ type: "finish" });
          log.end();
        })),
        Effect.andThen(FiberMap.run(forgetting, threadId, Effect.andThen(Effect.sleep(LOG_KEPT_FOR), Effect.sync(() => {
          if (logs.get(threadId) === log) logs.delete(threadId);
        })))),
      )),
      Effect.catchCause(() => Effect.void),
    ));
  });

  const send = Effect.fn("sendLocalMessage")(function* (threadId: string, body: typeof Send.Type) {
    const thread = yield* store.thread(threadId);
    if (thread.run) return yield* new ThreadBusy({ message: "The agent is still working on this thread." });
    if (thread.operation?.status === "running") return yield* new ThreadBusy({ message: "Wait for the Git operation to finish, then send again." });
    const chosen = yield* models.choose({ provider: body.provider ?? thread.agentProvider, model: body.model ?? thread.agentModel });
    yield* accounts.key(chosen.provider);
    yield* computer.host;
    const wanted = body.reasoningEffort ?? thread.agentReasoningEffort;
    const reasoningEffort = isReasoningEffort(wanted) ? wanted : undefined;
    const history = yield* store.messages(threadId);
    const now = Math.max(yield* Clock.currentTimeMillis, (history.at(-1)?.createdAt ?? 0) + 1);
    const user: Message = { messageId: body.message.id, role: "user", parts: body.message.parts, createdAt: now };
    if (history.some(({ messageId }) => messageId === user.messageId)) return yield* new ThreadBusy({ message: "This message was already sent." });
    const runId = `run_${crypto.randomUUID()}`;
    const assistantMessageId = crypto.randomUUID();
    if ((yield* store.thread(threadId)).run) return yield* new ThreadBusy({ message: "The agent is still working on this thread." });
    const changed = yield* store.changeThread(threadId, () => ({
      run: { status: "running", runId, assistantMessageId, startedAt: now },
      lastRun: undefined,
      agentProvider: chosen.provider,
      agentModel: chosen.model,
      agentReasoningEffort: reasoningEffort,
      settledOverride: undefined,
      snoozedUntil: undefined,
      unreadAt: undefined,
      updatedAt: now,
    }));
    yield* store.putMessage(threadId, user);
    yield* start(changed, { runId, assistantMessageId, startedAt: now, user, provider: chosen.provider, model: chosen.model, reasoningEffort });
    return { runId };
  }, Effect.uninterruptible);

  const stop = Effect.fn("stopLocalTurn")(function* (threadId: string) {
    yield* FiberMap.remove(running, threadId);
  });

  const create = Effect.fn("createLocalThread")(function* (input: typeof NewThread.Type) {
    const project = yield* store.project(input.projectId);
    const threadId = newId();
    const now = yield* Clock.currentTimeMillis;
    const chosen = yield* Effect.option(models.choose({ provider: input.agentProvider, model: input.agentModel }));
    const worktree = project.git && input.place === "worktree"
      ? yield* git.addWorktree(project, threadId, input.baseBranch || project.defaultBranch || "main")
      : undefined;
    const effort = input.agentReasoningEffort;
    yield* store.addThread({
      threadId,
      projectId: project.projectId,
      title: input.title?.trim() || DEFAULT_THREAD_TITLE,
      createdAt: now,
      updatedAt: now,
      workDir: worktree?.path ?? project.path,
      worktree: worktree?.path,
      baseBranch: project.git ? (worktree && input.baseBranch) || project.defaultBranch : undefined,
      featureBranch: worktree?.branch ?? (yield* git.currentBranchOf(project)),
      ...(chosen._tag === "Some" ? { agentProvider: chosen.value.provider, agentModel: chosen.value.model } : {}),
      agentReasoningEffort: isReasoningEffort(effort) ? effort : undefined,
      permissionMode: input.permissionMode ?? "ask",
      remembered: [],
    });
    yield* store.putProject({ ...project, updatedAt: now, lastOpenedAt: now });
    return threadId;
  });

  const fork = Effect.fn("forkLocalThread")(function* (threadId: string, messageId: string) {
    const source = yield* store.thread(threadId);
    if (source.run) return yield* new ThreadBusy({ message: "Wait for the agent to finish before you fork this thread." });
    const project = yield* store.project(source.projectId);
    const history = yield* store.messages(threadId);
    const end = history.findIndex((message) => message.messageId === messageId);
    if (end < 0) return yield* new ThreadBusy({ message: "That message is no longer in this thread." });
    const id = newId();
    const now = yield* Clock.currentTimeMillis;
    let worktree: { path: string; branch: string } | undefined;
    if (source.worktree) {
      worktree = yield* git.addWorktree(project, id, yield* git.headOf(source.workDir));
      yield* git.copyWork(source.workDir, worktree.path);
    }
    yield* store.addThread({
      ...source,
      threadId: id,
      title: `${source.title} (fork)`,
      createdAt: now,
      updatedAt: now,
      workDir: worktree?.path ?? source.workDir,
      worktree: worktree?.path,
      featureBranch: worktree?.branch ?? source.featureBranch,
      run: undefined,
      lastRun: undefined,
      operation: undefined,
      pullRequest: worktree ? undefined : source.pullRequest,
      pinnedAt: undefined,
      unreadAt: undefined,
      snoozedUntil: undefined,
      settledOverride: undefined,
    }, history.slice(0, end + 1).map((message): Message => ({ ...message, messageId: crypto.randomUUID() })));
    return id;
  });

  const remove = Effect.fn("deleteLocalThread")(function* (threadId: string) {
    const thread = yield* store.thread(threadId);
    yield* stop(threadId);
    yield* computer.stopProcesses(threadId);
    yield* git.removeWorktree(thread);
    logs.delete(threadId);
    yield* store.removeThread(threadId);
  });

  const nameThread = Effect.fn("nameLocalThread")(function* (threadId: string, message: string) {
    const names = yield* generateThreadNames({ write: models.write, threadId, conventions: accounts.conventions(), message }).pipe(
      Effect.catch((error) => Effect.as(
        Effect.logWarning("Could not generate a thread name", error),
        { title: normalizeGeneratedThreadTitle("", message), branch: undefined },
      )),
    );
    yield* store.changeThread(threadId, () => ({ title: names.title }));
    if (names.branch) {
      yield* git.nameBranch(threadId, names.branch).pipe(
        Effect.catch((error) => Effect.logWarning("Could not rename the thread's branch", error)),
      );
    }
    return { title: names.title };
  });

  const renameFromHistory = Effect.fnUntraced(function* (threadId: string) {
    const first = (yield* store.messages(threadId)).find(({ role }) => role === "user");
    return yield* nameThread(threadId, messageText(first?.parts ?? ([] as UIMessage["parts"])));
  });

  const addProject = Effect.fn("addLocalProject")(function* (path: string) {
    const found = yield* git.inspectFolder(path);
    const now = yield* Clock.currentTimeMillis;
    const known = store.projects().find((project) => project.path === found.path);
    const project: Project = { projectId: known?.projectId ?? newId(), updatedAt: now, lastOpenedAt: now, ...found };
    yield* store.putProject(project);
    return { projectId: project.projectId };
  });

  const removeProject = Effect.fn("removeLocalProject")(function* (projectId: string) {
    for (const thread of store.threads().filter((candidate) => candidate.projectId === projectId)) yield* remove(thread.threadId);
    yield* store.removeProject(projectId);
  });

  return {
    log: (threadId: string, runId: string) => {
      const log = logs.get(threadId);
      return log?.runId === runId ? log : undefined;
    },
    send,
    stop,
    create,
    fork,
    remove,
    nameThread,
    renameFromHistory,
    addProject,
    removeProject,
    setPermissionMode: Effect.fnUntraced(function* (threadId: string, permissionMode: Thread["permissionMode"]) {
      yield* store.changeThread(threadId, () => ({ permissionMode }));
      yield* approvals.recheck(threadId);
    }),
  };
});

export class Threads extends Context.Service<Threads, Effect.Success<typeof makeThreads>>()("@autopr/local/Threads") {
  static readonly layer = Layer.effect(Threads, makeThreads);
}
