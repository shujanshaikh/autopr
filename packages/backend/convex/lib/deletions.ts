import { v } from "convex/values";
import { Effect } from "effect";

import { dbRead } from "./functions";

export const purgeTargetValidator = v.union(
  v.object({ threadIds: v.array(v.string()) }),
  v.object({ projectId: v.string() }),
);

export const deletionsOf = Effect.fnUntraced(function* (authorId: string) {
  const purges = yield* dbRead((db) => db.query("purges").withIndex("by_author", (q) => q.eq("authorId", authorId)).collect());
  return ({ threadId, projectId }: { threadId: string; projectId: string }) => purges.some(({ target }) =>
    "projectId" in target ? target.projectId === projectId : target.threadIds.includes(threadId));
});
