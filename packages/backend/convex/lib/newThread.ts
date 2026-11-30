import { ConvexError } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { projectBuildingModel } from "./agentMetrics";
import type { CodexReasoningEffort } from "./codexModels";
import type { PilotState } from "./pilot";
import { type AgentProvider, DEFAULT_PROJECT_SETTINGS, MAX_MODEL_ID_LENGTH } from "./projectSettings";
import { createThreadFeatureBranch, DEFAULT_THREAD_TITLE, MAX_BRANCH_LENGTH, resolveThreadBaseBranch } from "./threadWorktree";
import { getUserSettingsForAuthor, projectDemoDefault, requireDemoAllowed } from "./userSettings";

export interface NewThread {
  title?: string;
  demoEnabled?: boolean;
  baseBranch?: string;
  agentProvider?: AgentProvider;
  agentModel?: string;
  agentReasoningEffort?: CodexReasoningEffort;
  pilot?: PilotState;
  pilotThreadId?: string;
}

export async function insertNewThread(ctx: MutationCtx, authorId: string, project: Doc<"projects">, args: NewThread) {
  const agentSettings = project.agentSettings ?? DEFAULT_PROJECT_SETTINGS;
  const demoEnabled = args.demoEnabled
    ?? projectDemoDefault(agentSettings, await getUserSettingsForAuthor(ctx, authorId));
  if (demoEnabled) await requireDemoAllowed(ctx, authorId, agentSettings.computerUseEnabled);

  const now = Date.now();
  const threadId = crypto.randomUUID();
  const title = args.title?.trim() || DEFAULT_THREAD_TITLE;
  const hasModelOverride = args.agentProvider !== undefined || args.agentModel !== undefined;
  const projectModel = hasModelOverride ? undefined : await projectBuildingModel(ctx, authorId, agentSettings);
  const agentProvider = hasModelOverride ? args.agentProvider : projectModel?.provider;
  const agentModel = hasModelOverride ? args.agentModel?.trim() : projectModel?.modelId;
  const usesProjectModel = agentProvider === agentSettings.model?.provider && agentModel === agentSettings.model?.modelId;
  const agentReasoningEffort = args.agentReasoningEffort ?? (usesProjectModel ? agentSettings.model?.reasoningEffort : undefined);
  if (
    (agentProvider && !agentModel) ||
    (!agentProvider && agentModel) ||
    (agentModel?.length ?? 0) > MAX_MODEL_ID_LENGTH
  ) {
    throw new ConvexError({ code: "INVALID_AGENT_MODEL_SELECTION" });
  }
  const baseBranch = args.baseBranch?.trim() || resolveThreadBaseBranch({}, project);
  if (baseBranch && baseBranch.length > MAX_BRANCH_LENGTH) throw new ConvexError({ code: "INVALID_BASE_BRANCH" });

  await ctx.db.insert("threads", {
    threadId,
    projectId: project.projectId,
    authorId,
    title,
    agentProvider,
    agentModel,
    agentReasoningEffort,
    agentSettings,
    createdAt: now,
    updatedAt: now,
    isLive: false,
    demoEnabled,
    workspaceMode: "worktree",
    baseBranch,
    featureBranch: createThreadFeatureBranch(title, threadId),
    worktreeStatus: "pending",
    worktreeUpdatedAt: now,
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "worktree_created",
    ...(args.pilot ? { pilot: args.pilot } : {}),
    ...(args.pilotThreadId ? { pilotThreadId: args.pilotThreadId } : {}),
  });

  return threadId;
}
