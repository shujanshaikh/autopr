import { AGENT_PROVIDERS } from "@autopr/backend/convex/lib/projectSettings";
import { parseThreadDiffScope } from "@autopr/shared/thread-diff";
import { Clock, Context, Effect, Layer, Schema } from "effect";

import { Accounts, Keys } from "./accounts";
import { Answer, Approvals } from "./approvals";
import { Computer } from "./computer";
import { Git } from "./git";
import { Models } from "./models";
import { PERMISSION_MODES } from "./policy";
import type { Thread } from "./records";
import { Store, type Topic } from "./store";
import { NewThread, Send, Threads } from "./threads";
import {
  earlierCost,
  earlierTurns,
  foundThreads,
  latestTurn,
  projectView,
  recentThreads,
  settledThreads,
  threadRow,
  threadView,
} from "./views";

export class UnknownRequest extends Schema.TaggedError<UnknownRequest>()("UnknownRequest", { name: Schema.String }) {
  override get message() {
    return `Threads on this computer do not support ${this.name}.`;
  }
}

const OfThread = Schema.Struct({ threadId: Schema.String });
const OfProject = Schema.Struct({ projectId: Schema.String });
const Page = Schema.Struct({ numItems: Schema.Finite });

const GitAction = Schema.Struct({
  action: Schema.Literals(["commit", "push", "create_pr", "commit_push", "push_create_pr", "commit_push_create_pr", "pull"]),
  operationId: Schema.String,
  commitMessage: Schema.optional(Schema.String),
});
const Title = Schema.Struct({ action: Schema.Literal("generate_title"), message: Schema.String });
const NewTitle = Schema.Struct({ action: Schema.Literal("regenerate_title") });
const Conventions = Schema.Struct({
  commitStyle: Schema.optional(Schema.Literals(["repository", "conventional", "custom"])),
  commitInstructions: Schema.optional(Schema.String),
  branchNaming: Schema.optional(Schema.Literals(["static", "semantic", "custom"])),
  branchInstructions: Schema.optional(Schema.String),
});

const THREAD_PATH = /^\/api\/project\/([^/?]+)\/thread\/([^/?]+)(\/agent(?:\/([^/?]+))?)?(?:\?(.*))?$/;

const makeApi = Effect.gen(function* () {
  const store = yield* Store;
  const accounts = yield* Accounts;
  const approvals = yield* Approvals;
  const computer = yield* Computer;
  const git = yield* Git;
  const models = yield* Models;
  const threads = yield* Threads;

  const row = (thread: Thread) => threadRow(thread, approvals.pending(thread.threadId));

  const accept = <S extends Schema.ConstraintDecoder<unknown>, A, E, R>(schema: S, handle: (input: S["Type"]) => Effect.Effect<A, E, R>) =>
    (input: unknown) => Effect.flatMap(Schema.decodeUnknownEffect(schema)(input), handle);

  const change = <S extends Schema.ConstraintDecoder<{ readonly threadId: string }>>(schema: S, next: (input: S["Type"], now: number, thread: Thread) => Partial<Thread>) =>
    accept(schema, (input) => Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.asVoid(store.changeThread(input.threadId, (thread) => next(input, now, thread)))));

  const WithSettled = Schema.Struct({ settledBefore: Schema.Finite });

  const queries = {
    "projects:list": { topics: (): Topic[] => ["projects"], read: () => Effect.sync(() => store.projects().map(projectView)) },
    "threads:listForSidebar": {
      topics: (): Topic[] => ["threads"],
      read: accept(WithSettled, ({ settledBefore }) => Effect.sync(() => recentThreads(store.threads(), settledBefore).map(row))),
    },
    "threads:listSettledForSidebar": {
      topics: (): Topic[] => ["threads"],
      read: accept(Schema.Struct({ settledBefore: Schema.Finite, paginationOpts: Page }), ({ settledBefore, paginationOpts }) => Effect.sync(() => {
        const settled = settledThreads(store.threads(), settledBefore);
        return { page: settled.slice(0, paginationOpts.numItems).map(row), isDone: settled.length <= paginationOpts.numItems };
      })),
    },
    "threads:searchForSidebar": {
      topics: (): Topic[] => ["threads"],
      read: accept(Schema.Struct({ search: Schema.String }), ({ search }) => Effect.sync(() => foundThreads(store.threads(), search).map(row))),
    },
    "threads:get": {
      topics: ofThread("thread"),
      read: accept(OfThread, ({ threadId }) => store.thread(threadId).pipe(
        Effect.map((thread) => threadView(thread, approvals.pending(threadId))),
        Effect.catchTag("NotFound", () => Effect.succeed(null)),
      )),
    },
    "threads:getLatestGitOperation": {
      topics: ofThread("thread"),
      read: accept(OfThread, ({ threadId }) => store.thread(threadId).pipe(
        Effect.map(({ operation }) => operation ?? null),
        Effect.catchTag("NotFound", () => Effect.succeed(null)),
      )),
    },
    "messages:listLatestTurn": {
      topics: ofThread("messages"),
      read: accept(OfThread, ({ threadId }) => Effect.map(store.messages(threadId), latestTurn)),
    },
    "messages:pageEarlierTurns": {
      topics: ofThread("messages"),
      read: accept(Schema.Struct({ threadId: Schema.String, paginationOpts: Page }), ({ threadId, paginationOpts }) =>
        Effect.map(store.messages(threadId), (messages) => earlierTurns(messages, paginationOpts.numItems))),
    },
    "messages:earlierTurnsCost": {
      topics: ofThread("messages"),
      read: accept(OfThread, ({ threadId }) => Effect.map(store.messages(threadId), earlierCost)),
    },
    "harness:status": { topics: (): Topic[] => ["keys"], read: () => models.status },
    "computer:status": {
      topics: (): Topic[] => [],
      read: () => computer.host.pipe(
        Effect.map(() => ({ ready: true, os: computer.os })),
        Effect.catch((error) => Effect.succeed({ ready: false, os: computer.os, problem: error.message })),
      ),
    },
  };

  const calls = {
    "projects:add": accept(Schema.Struct({ path: Schema.String }), ({ path }) => threads.addProject(path)),
    "projects:remove": accept(OfProject, ({ projectId }) => threads.removeProject(projectId)),
    "projects:branches": accept(OfProject, ({ projectId }) => Effect.flatMap(store.project(projectId), git.listBranches)),
    "projects:markOpened": accept(OfProject, ({ projectId }) => Effect.gen(function* () {
      const project = yield* store.project(projectId);
      yield* store.putProject({ ...project, lastOpenedAt: yield* Clock.currentTimeMillis });
    })),
    "threads:create": accept(NewThread, threads.create),
    "threads:fork": accept(Schema.Struct({ threadId: Schema.String, messageId: Schema.String }), ({ threadId, messageId }) => threads.fork(threadId, messageId)),
    "threads:setPinned": change(Schema.Struct({ threadId: Schema.String, pinned: Schema.Boolean }), ({ pinned }, now) => ({ pinnedAt: pinned ? now : undefined })),
    "threads:setSettlement": change(Schema.Struct({ threadId: Schema.String, settled: Schema.Boolean }), ({ settled }) => ({ settledOverride: settled ? "settled" : "active" })),
    "threads:setSnoozedUntil": change(
      Schema.Struct({ threadId: Schema.String, snoozedUntil: Schema.NullOr(Schema.Finite) }),
      ({ snoozedUntil }) => ({ snoozedUntil: snoozedUntil ?? undefined }),
    ),
    "threads:setUnread": change(
      Schema.Struct({ threadId: Schema.String, unread: Schema.Boolean, seenUnreadAt: Schema.optional(Schema.Finite) }),
      ({ unread, seenUnreadAt }, now, thread) => {
        if (unread) return { unreadAt: now };
        return seenUnreadAt !== undefined && (thread.unreadAt ?? 0) > seenUnreadAt ? {} : { unreadAt: undefined };
      },
    ),
    "threads:updateTitle": change(Schema.Struct({ threadId: Schema.String, title: Schema.String }), ({ title }) => ({ title: title.trim().slice(0, 200) })),
    "threads:setAgentModelSelection": change(
      Schema.Struct({ threadId: Schema.String, provider: Schema.Literals(AGENT_PROVIDERS), model: Schema.String }),
      ({ provider, model }) => ({ agentProvider: provider, agentModel: model }),
    ),
    "threads:setPermissionMode": accept(
      Schema.Struct({ threadId: Schema.String, permissionMode: Schema.Literals(PERMISSION_MODES) }),
      ({ threadId, permissionMode }) => threads.setPermissionMode(threadId, permissionMode),
    ),
    "approvals:answer": accept(
      Schema.Struct({ threadId: Schema.String, id: Schema.String, answer: Answer }),
      ({ threadId, id, answer }) => approvals.answer(threadId, id, answer),
    ),
    "keys:set": accept(Keys, accounts.setKeys),
    "preferences:set": accept(Conventions, (conventions) => Effect.sync(() => accounts.setConventions(conventions))),
  };

  const runGit = accept(GitAction, Effect.succeed);

  const http = Effect.fn("localRequest")(function* (method: string, path: string, body: unknown) {
    const [, , threadPart, agent, run, query] = THREAD_PATH.exec(path) ?? [];
    if (!threadPart) return yield* new UnknownRequest({ name: path });
    const threadId = decodeURIComponent(threadPart);
    if (agent && method === "POST") {
      return run ? yield* Effect.as(threads.stop(threadId), {}) : yield* accept(Send, (input) => threads.send(threadId, input))(body);
    }
    if (method === "DELETE") return yield* Effect.as(threads.remove(threadId), {});
    if (method === "GET") {
      const search = new URLSearchParams(query);
      if (search.has("gitStatus")) return { status: yield* git.status(threadId) };
      if (search.has("branchDiff")) {
        const scope = parseThreadDiffScope(search.get("scope") ?? undefined);
        return yield* git.diff(threadId, scope ?? { kind: "branch" }, search.get("since") ?? undefined);
      }
    }
    if (method === "POST") {
      if (Schema.is(Title)(body)) return yield* threads.nameThread(threadId, body.message);
      if (Schema.is(NewTitle)(body)) return yield* threads.renameFromHistory(threadId);
      return yield* git.act(threadId, yield* runGit(body));
    }
    return yield* new UnknownRequest({ name: `${method} ${path}` });
  });

  const lookup = <T extends object>(table: T, name: string) =>
    Object.hasOwn(table, name) ? Effect.succeed(table[name as keyof T]) : Effect.fail(new UnknownRequest({ name }));

  return {
    call: (name: string, args: unknown) => Effect.flatMap(lookup(calls, name), (handle): Effect.Effect<unknown, { readonly message: string }> => handle(args)),
    query: (name: string) => lookup(queries, name),
    http,
    log: threads.log,
  };
});

function ofThread(kind: "thread" | "messages") {
  return (args: unknown): Topic[] => Schema.is(OfThread)(args) ? [`${kind}:${args.threadId}`] : [];
}

export class Api extends Context.Service<Api, Effect.Success<typeof makeApi>>()("@autopr/local/Api") {
  static readonly layer = Layer.effect(Api, makeApi);
}
