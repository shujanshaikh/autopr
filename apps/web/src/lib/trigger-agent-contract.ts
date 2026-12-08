import type { PilotRole } from "@autopr/shared/pilot";
import { Schema } from "effect";
import { AGENT_PROVIDERS, type AgentProvider, type ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";

import type { ThreadPullRequestCiContext } from "#/lib/pull-request-ci";

export const AGENT_TASK_ID = "autopr-agent";
export const AUTOMATION_TASK_ID = "autopr-automation";
export const AUTOMATION_CLOCK_TASK_ID = "autopr-automation-clock";
export const AUTOPILOT_TASK_ID = "autopr-autopilot";
export const PILOT_TASK_ID = "autopr-pilot";
export const PR_REVIEW_TASK_ID = "autopr-pr-review";
export const SETUP_SNAPSHOT_TASK_ID = "autopr-setup-snapshot";
export const AGENT_STREAM_ID = "assistant-ui";
export const AGENT_IDEMPOTENCY_KEY_TTL = "2h";

export function agentRunTags(thread: { projectId: string; threadId: string }) {
  return [`project:${thread.projectId}`, `thread:${thread.threadId}`];
}

export function agentUserTag(userId: string) {
  return `user:${userId}`;
}

export interface PilotRunContext {
  role: PilotRole;
  threadId: string;
  name: string;
  organizationId?: string;
  roster?: string;
}

export interface ThreadRunContext {
  projectId: string;
  threadId: string;
  sandboxCacheKey: string;
  sandboxId?: string;
  sandboxWorkDir: string;
  machineContext?: string;
  repoUrl?: string;
  repoBranch?: string;
  repoBaseBranch?: string;
  subAgentsEnabled?: boolean;
  pullRequestCi?: ThreadPullRequestCiContext;
  pilot?: PilotRunContext;
}

export function buildThreadRunContext(options: {
  project: Doc<"projects">;
  thread: Doc<"threads">;
  workspace: { worktreePath: string; featureBranch: string; baseBranch?: string };
  sandbox: { sandboxId: string };
  machineContext: string;
  pullRequestCi?: ThreadPullRequestCiContext;
  pilot?: PilotRunContext;
}): ThreadRunContext {
  const { project, thread } = options;
  return {
    projectId: project.projectId,
    threadId: thread.threadId,
    sandboxCacheKey: `${project.sandboxCacheKey}:thread:${thread.threadId}`,
    sandboxId: options.sandbox.sandboxId,
    sandboxWorkDir: options.workspace.worktreePath,
    machineContext: options.machineContext,
    repoUrl: project.cloneUrl,
    repoBranch: options.workspace.featureBranch,
    repoBaseBranch: options.workspace.baseBranch,
    subAgentsEnabled: thread.agentSettings?.subAgentsEnabled ?? true,
    ...(options.pullRequestCi ? { pullRequestCi: options.pullRequestCi } : {}),
    ...(options.pilot ? { pilot: options.pilot } : {}),
  };
}

export interface TurnModel {
  provider: AgentProvider;
  modelId: string;
  reasoningEffort?: ReasoningEffort;
}

export interface AgentTaskOptions extends ThreadRunContext {
  userMessageId: string;
  assistantMessageId: string;
  persistenceToken: string;
  userId: string;
  startedAt: number;
  model: TurnModel;
  repository?: string;
  sideThread?: boolean;
  mainThreadNote?: string;
}

export interface AgentPromptFile {
  url: string;
  mediaType: string;
  filename?: string;
}

export interface AgentTaskPayload {
  options: AgentTaskOptions;
  prompt: { text: string; files: AgentPromptFile[] };
  resume?: { from: string; handovers: number; recoveries: number };
}

export const AgentModelRequest = Schema.Struct({
  provider: Schema.optional(Schema.Literals(AGENT_PROVIDERS)),
  model: Schema.optional(Schema.String),
  reasoningEffort: Schema.optional(Schema.String),
});

export type AgentChatClientInput = typeof AgentModelRequest.Type;
