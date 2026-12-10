import { Clock, Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { requireOwnedDevice } from "./device";
import { ClientError } from "./errors";
import { dbWrite } from "./functions";
import type { PilotState } from "./pilot";
import { type AgentProvider, DEFAULT_PROJECT_SETTINGS, MAX_MODEL_ID_LENGTH, type ReasoningEffort, storedModelSelection } from "./projectSettings";
import { createThreadFeatureBranch, DEFAULT_THREAD_TITLE, MAX_BRANCH_LENGTH, resolveThreadBaseBranch } from "./threadWorktree";

export interface NewThread {
  title?: string;
  baseBranch?: string;
  agentProvider?: AgentProvider;
  agentModel?: string;
  agentReasoningEffort?: ReasoningEffort;
  pilot?: PilotState;
  pilotThreadId?: string;
  deviceId?: string;
}

export const insertNewThread = Effect.fnUntraced(function* (authorId: string, project: Doc<"projects">, args: NewThread) {
  const agentSettings = project.agentSettings ?? DEFAULT_PROJECT_SETTINGS;
  const now = yield* Clock.currentTimeMillis;
  const threadId = crypto.randomUUID();
  const title = args.title?.trim() || DEFAULT_THREAD_TITLE;
  const hasModelOverride = args.agentProvider !== undefined || args.agentModel !== undefined;
  const projectModel = storedModelSelection(agentSettings.model);
  const agentProvider = hasModelOverride ? args.agentProvider : projectModel?.provider;
  const agentModel = hasModelOverride ? args.agentModel?.trim() : projectModel?.modelId;
  const usesProjectModel = agentProvider === projectModel?.provider && agentModel === projectModel?.modelId;
  const agentReasoningEffort = args.agentReasoningEffort ?? (usesProjectModel ? projectModel?.reasoningEffort : undefined);
  if (
    (agentProvider && !agentModel) ||
    (!agentProvider && agentModel) ||
    (agentModel?.length ?? 0) > MAX_MODEL_ID_LENGTH
  ) {
    return yield* new ClientError({ code: "INVALID_AGENT_MODEL_SELECTION" });
  }
  const baseBranch = args.baseBranch?.trim() || resolveThreadBaseBranch({}, project);
  if (baseBranch && baseBranch.length > MAX_BRANCH_LENGTH) return yield* new ClientError({ code: "INVALID_BASE_BRANCH" });

  const device = args.deviceId ? yield* requireOwnedDevice(args.deviceId, authorId) : undefined;

  yield* dbWrite((db) => db.insert("threads", {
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
    baseBranch,
    featureBranch: createThreadFeatureBranch(title, threadId),
    worktreeStatus: "pending",
    worktreeUpdatedAt: now,
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "worktree_created",
    ...(device ? { deviceId: device.deviceId } : {}),
    ...(args.pilot ? { pilot: args.pilot } : {}),
    ...(args.pilotThreadId ? { pilotThreadId: args.pilotThreadId } : {}),
  }));

  return threadId;
});
