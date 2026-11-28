"use node";

import { v } from "convex/values";
import { Effect } from "effect";

import { action } from "./_generated/server";
import { currentUserId } from "./lib/action";
import { runNodeAction } from "./lib/nodeRuntime";
import { RecordingUploads } from "./lib/recordingUploads";
import { screenshotUrl } from "./lib/screenshotArtifacts";
import { ThreadWorkspaces } from "./lib/threadWorkspaces";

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

export const uploadScreenshots = action({
  args: {
    projectId: v.string(),
    threadId: v.string(),
  },
  returns: v.array(v.object({ fileName: v.string(), url: v.string() })),
  handler: (ctx, args): Promise<Array<{ fileName: string; url: string }>> => runNodeAction(ctx, Effect.gen(function* () {
    const siteUrl = process.env.CONVEX_SITE_URL;
    if (!siteUrl) return [];
    const authorId = yield* currentUserId;
    const workspace = yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve({ authorId, ...args }));
    const uploads = yield* RecordingUploads.use((recordings) =>
      recordings.uploadScreenshots(authorId, { ...args, worktreePath: workspace.worktreePath }));
    return uploads.map(({ fileName, screenshotId }) => ({ fileName, url: screenshotUrl(siteUrl, args.threadId, screenshotId) }));
  })),
});
