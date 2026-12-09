import { Effect, Predicate } from "effect";

import { ClientError } from "./errors";
import { currentIdentity, currentUserId, dbRead } from "./functions";

export const identityOrganizationId = Effect.map(currentIdentity, (identity) =>
  Predicate.isString(identity?.org_id) ? identity.org_id : undefined);

export const findOwnedThread = Effect.fnUntraced(function* (threadId: string, authorId: string) {
  const thread = yield* dbRead((db) => db.query("threads").withIndex("by_thread_id", (q) => q.eq("threadId", threadId)).unique());
  return thread?.authorId === authorId ? thread : null;
});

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
