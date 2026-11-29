import type { PilotRole } from "@autopr/shared/pilot";
import type { ModelMessage } from "ai";
import { Schema } from "effect";
import { AGENT_PROVIDERS } from "@autopr/backend/convex/lib/projectSettings";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { ClaudeReasoningEffort } from "@autopr/backend/convex/lib/claudeModels";
import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import type { GrokReasoningEffort } from "@autopr/backend/convex/lib/grokModels";

import type { ThreadPullRequestCiContext } from "#/lib/pull-request-ci";

export const AGENT_TASK_ID = "autopr-agent";
export const AGENT_CHAT_TASK_ID = "autopr-chat-agent";
export const AUTOPILOT_TASK_ID = "autopr-autopilot";
export const PILOT_TASK_ID = "autopr-pilot";
export const PR_REVIEW_TASK_ID = "autopr-pr-review";
export const SETUP_SNAPSHOT_TASK_ID = "autopr-setup-snapshot";
export const AGENT_CHAT_OPERATION_HEADER = "x-autopr-agent-chat-operation";
export const AGENT_STREAM_ID = "assistant-ui";
export const AGENT_IDEMPOTENCY_KEY_TTL = "2h";
export const AGENT_GRANT_TTL_MS = 2 * 60 * 60 * 1000;

export function agentRunTags(thread: { projectId: string; threadId: string }) {
  return [`project:${thread.projectId}`, `thread:${thread.threadId}`];
}

export function agentUserTag(userId: string) {
  return `user:${userId}`;
}

export function threadSandboxCacheKey(projectCacheKey: string, threadId: string) {
  return `${projectCacheKey}:thread:${threadId}`;
}

export type AgentTaskId = typeof AGENT_TASK_ID | typeof AGENT_CHAT_TASK_ID;

export interface AgentGrantContext<TTaskId extends AgentTaskId = AgentTaskId> {
  userId: string;
  taskId: TTaskId;
  contextId: string;
}

export interface CodexAgentModelOptions<TTaskId extends AgentTaskId = AgentTaskId> {
  provider: "openai-codex";
  modelId: string;
  reasoningEffort: CodexReasoningEffort;
  promptCacheKey?: string;
  credentialsGrantId: string;
  credentialsGrantContext: AgentGrantContext<TTaskId>;
}

export interface GrokAgentModelOptions<TTaskId extends AgentTaskId = AgentTaskId> {
  provider: "xai";
  modelId: string;
  reasoningEffort?: GrokReasoningEffort;
  promptCacheKey?: string;
  credentialsGrantId: string;
  credentialsGrantContext: AgentGrantContext<TTaskId>;
}

export interface AnthropicAgentModelOptions<TTaskId extends AgentTaskId = AgentTaskId> {
  provider: "anthropic";
  modelId: string;
  reasoningEffort: ClaudeReasoningEffort;
  promptCacheKey?: string;
  credentialsGrantContext: AgentGrantContext<TTaskId>;
}

export type AgentModelOptions<TTaskId extends AgentTaskId = AgentTaskId> =
  | CodexAgentModelOptions<TTaskId>
  | GrokAgentModelOptions<TTaskId>
  | AnthropicAgentModelOptions<TTaskId>;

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
  demoEnabled?: boolean;
  computerUseEnabled?: boolean;
  subAgentsEnabled?: boolean;
  pullRequestCi?: ThreadPullRequestCiContext;
  pilot?: PilotRunContext;
}

export function buildThreadRunContext(options: {
  project: Doc<"projects">;
  thread: Doc<"threads">;
  userSettings: { demoRecordingExperimentEnabled?: boolean } | null;
  workspace: { worktreePath: string; featureBranch: string; baseBranch?: string };
  sandbox: { sandboxId: string };
  machineContext: string;
  pullRequestCi?: ThreadPullRequestCiContext;
  pilot?: PilotRunContext;
}): ThreadRunContext {
  const { project, thread } = options;
  const computerUseEnabled = thread.agentSettings?.computerUseEnabled ?? true;
  return {
    projectId: project.projectId,
    threadId: thread.threadId,
    sandboxCacheKey: threadSandboxCacheKey(project.sandboxCacheKey, thread.threadId),
    sandboxId: options.sandbox.sandboxId,
    sandboxWorkDir: options.workspace.worktreePath,
    machineContext: options.machineContext,
    repoUrl: project.cloneUrl,
    repoBranch: options.workspace.featureBranch,
    repoBaseBranch: options.workspace.baseBranch,
    computerUseEnabled,
    subAgentsEnabled: thread.agentSettings?.subAgentsEnabled ?? true,
    demoEnabled: Boolean(
      computerUseEnabled && thread.demoEnabled && options.userSettings?.demoRecordingExperimentEnabled,
    ),
    ...(options.pullRequestCi ? { pullRequestCi: options.pullRequestCi } : {}),
    ...(options.pilot ? { pilot: options.pilot } : {}),
  };
}

export interface AgentTaskOptions extends ThreadRunContext {
  assistantMessageId: string;
  persistenceToken: string;
  model: AgentModelOptions<typeof AGENT_TASK_ID>;
}

export interface AgentTaskPayload {
  messages: ModelMessage[];
  options: AgentTaskOptions;
}

export const AgentModelRequest = Schema.Struct({
  provider: Schema.optional(Schema.Literals(AGENT_PROVIDERS)),
  model: Schema.optional(Schema.String),
  reasoningEffort: Schema.optional(Schema.String),
});

export type AgentChatClientInput = typeof AgentModelRequest.Type;

export interface AgentChatClientData extends ThreadRunContext, Record<string, unknown> {
  persistenceToken: string;
  model: AgentModelOptions<typeof AGENT_CHAT_TASK_ID>;
}
