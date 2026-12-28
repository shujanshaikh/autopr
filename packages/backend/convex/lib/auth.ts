import { Effect, Predicate } from "effect";

import { deletionsOf } from "./deletions";
import { ClientError } from "./errors";
import { currentIdentity, currentUserId, dbRead } from "./functions";

export const identityOrganizationId = Effect.map(currentIdentity, (identity) =>
  Predicate.isString(identity?.org_id) ? identity.org_id : undefined);

export const findOwnedThreads = Effect.fnUntraced(function* (threadIds: ReadonlyArray<string>, authorId: string) {
  const [isDeleted, threads] = yield* Effect.all([
    deletionsOf(authorId),
    Effect.forEach(threadIds, (threadId) => dbRead((db) => db
      .query("threads")
      .withIndex("by_thread_id", (q) => q.eq("threadId", threadId))
      .unique()), { concurrency: "unbounded" }),
  ], { concurrency: "unbounded" });
  return threads.map((thread) => thread?.authorId === authorId && !isDeleted(thread) ? thread : null);
});

export const findOwnedThread = (threadId: string, authorId: string) =>
  Effect.map(findOwnedThreads([threadId], authorId), ([thread]) => thread ?? null);

export const findOwnedProject = Effect.fnUntraced(function* (projectId: string, authorId: string) {
  const project = yield* dbRead((db) => db.query("projects").withIndex("by_project_id", (q) => q.eq("projectId", projectId)).unique());
  return project?.authorId === authorId ? project : null;
});

export const requireOwnedThread = Effect.fnUntraced(function* (threadId: string, authorId?: string) {
  const thread = yield* findOwnedThread(threadId, authorId ?? (yield* currentUserId));
  if (!thread) return yield* new ClientError({ code: "UNAUTHORIZED" });
  return thread;
});

export const requireOwnedProject = Effect.fnUntraced(function* (projectId: string, authorId?: string) {
  const project = yield* findOwnedProject(projectId, authorId ?? (yield* currentUserId));
  if (!project) return yield* new ClientError({ code: "UNAUTHORIZED" });
  return project;
});
