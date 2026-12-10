import type { PilotRole } from "@autopr/shared/pilot";
import { MAX_SUBAGENT_DEPTH, subagentDepth, type SubagentPlacement } from "@autopr/shared/subagent";
import { Schema } from "effect";
import { AGENT_PROVIDERS, type AgentProvider, type ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";

import type { ThreadPullRequestCiContext } from "#/lib/pull-request-ci";

export const AGENT_TASK_ID = "autopr-agent";
export const AUTOPILOT_TASK_ID = "autopr-autopilot";
export const PILOT_TASK_ID = "autopr-pilot";
export const SUBAGENT_WAKE_TASK_ID = "autopr-subagent-wake";
export const PR_REVIEW_TASK_ID = "autopr-pr-review";
export const SETUP_SNAPSHOT_TASK_ID = "autopr-setup-snapshot";
export const AGENT_STREAM_ID = "assistant-ui";
export const AGENT_IDEMPOTENCY_KEY_TTL = "2h";

export function agentRunTags(thread: { projectId: string; threadId: string }) {
  return [`project:${thread.projectId}`, `thread:${thread.threadId}`];
}

export interface PilotRunContext {
  role: PilotRole;
  threadId: string;
  name: string;
  organizationId?: string;
  roster?: string;
}

export interface SubagentRunContext {
  path: string;
  placement: SubagentPlacement;
  parentThreadId: string;
}

export interface ThreadRunContext {
  projectId: string;
  threadId: string;
  sandboxCacheKey: string;
  sandboxId?: string;
  sandboxWorkDir: string;
  machineContext?: string;
  repoBranch?: string;
  repoBaseBranch?: string;
  canStartSubagents?: boolean;
  pullRequestCi?: ThreadPullRequestCiContext;
  pilot?: PilotRunContext;
  subagent?: SubagentRunContext;
}

export function buildThreadRunContext(options: {
  project: Doc<"projects">;
  thread: Doc<"threads">;
  workspace: { worktreePath: string; featureBranch: string; baseBranch?: string };
  sandbox: { sandboxId: string };
  machineContext: string;
  pullRequestCi?: ThreadPullRequestCiContext;
  pilot?: PilotRunContext;
  sideThread?: boolean;
}): ThreadRunContext {
  const { project, thread } = options;
  const { subagent } = thread;
  return {
    projectId: project.projectId,
    threadId: thread.threadId,
    sandboxCacheKey: `${project.sandboxCacheKey}:thread:${thread.threadId}`,
    sandboxId: options.sandbox.sandboxId,
    sandboxWorkDir: options.workspace.worktreePath,
    machineContext: options.machineContext,
    repoBranch: options.workspace.featureBranch,
    repoBaseBranch: options.workspace.baseBranch,
    canStartSubagents: (thread.agentSettings?.subAgentsEnabled ?? true)
      && !thread.pilot
      && !options.sideThread
      && subagentDepth(subagent?.path) < MAX_SUBAGENT_DEPTH,
    ...(options.pullRequestCi ? { pullRequestCi: options.pullRequestCi } : {}),
    ...(options.pilot ? { pilot: options.pilot } : {}),
    ...(subagent?.placement
      ? { subagent: { path: subagent.path, placement: subagent.placement, parentThreadId: subagent.parentThreadId } }
      : {}),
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
  organizationId?: string;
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
