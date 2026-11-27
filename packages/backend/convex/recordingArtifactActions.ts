"use node";

import { v } from "convex/values";
import { Effect } from "effect";

import { action } from "./_generated/server";
import { currentUserId } from "./lib/action";
import { runNodeAction } from "./lib/nodeRuntime";
import { RecordingUploads } from "./lib/recordingUploads";

export const ensureUploaded = action({
  args: {
    projectId: v.string(),
    threadId: v.string(),
    recordingId: v.string(),
  },
  returns: v.object({
    status: v.literal("uploaded"),
    url: v.string(),
  }),
  handler: (ctx, args): Promise<{ status: "uploaded"; url: string }> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* RecordingUploads.use((uploads) => uploads.ensureUploaded(authorId, args));
  })),
});
