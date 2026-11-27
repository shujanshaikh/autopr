import type { ModelMessage } from "ai";
import { Schema } from "effect";
import { AGENT_PROVIDERS } from "@autopr/backend/convex/lib/projectSettings";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import type { GrokReasoningEffort } from "@autopr/backend/convex/lib/grokModels";
import {
  resolvedSandboxProvider,
  type SandboxProvider,
} from "@autopr/config/sandbox-providers";

export const AGENT_TASK_ID = "autopr-agent";
export const AGENT_CHAT_TASK_ID = "autopr-chat-agent";
export const AGENT_CHAT_OPERATION_HEADER = "x-autopr-agent-chat-operation";
export const AGENT_STREAM_ID = "assistant-ui";
// Trigger runs can execute for one hour; keep duplicate start requests bound
// to the original run for long enough to cover that entire lifecycle.
export const AGENT_IDEMPOTENCY_KEY_TTL = "2h";
/** Model credential grants live as long as the run they were issued for can. */
export const AGENT_GRANT_TTL_MS = 2 * 60 * 60 * 1000;

/** Tags every agent run carries; run lookups require them to match the thread. */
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

/** The run a model credential grant is bound to; redeeming it elsewhere fails. */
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
  /**
   * Opaque reference to the ChatGPT session credentials stored in WorkOS
   * Vault. The cookie itself must never appear on a Trigger.dev payload
   * because Trigger retains run payloads and session metadata; the worker
   * redeems this short-lived grant inside the run instead.
   */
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

export type AgentModelOptions<TTaskId extends AgentTaskId = AgentTaskId> =
  | CodexAgentModelOptions<TTaskId>
  | GrokAgentModelOptions<TTaskId>;

/** Server-trusted thread context both agent tasks run with. */
export interface ThreadRunContext {
  projectId: string;
  threadId: string;
  sandboxCacheKey: string;
  sandboxId?: string;
  sandboxProvider: SandboxProvider;
  sandboxWorkDir: string;
  repoUrl?: string;
  repoBranch?: string;
  demoEnabled?: boolean;
  computerUseEnabled?: boolean;
  subAgentsEnabled?: boolean;
}

export function buildThreadRunContext(options: {
  project: Doc<"projects">;
  thread: Doc<"threads">;
  userSettings: { demoRecordingExperimentEnabled?: boolean } | null;
  workspace: { worktreePath: string; featureBranch: string };
}): ThreadRunContext {
  const { project, thread } = options;
  const computerUseEnabled = thread.agentSettings?.computerUseEnabled ?? true;
  return {
    projectId: project.projectId,
    threadId: thread.threadId,
    sandboxCacheKey: threadSandboxCacheKey(project.sandboxCacheKey, thread.threadId),
    sandboxId: project.sandboxId,
    sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
    sandboxWorkDir: options.workspace.worktreePath,
    repoUrl: project.cloneUrl,
    repoBranch: options.workspace.featureBranch,
    computerUseEnabled,
    subAgentsEnabled: thread.agentSettings?.subAgentsEnabled ?? true,
    demoEnabled: Boolean(
      computerUseEnabled && thread.demoEnabled && options.userSettings?.demoRecordingExperimentEnabled,
    ),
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

/**
 * Browser-controlled model preferences. The server validates these and replaces
 * the chat wire metadata with AgentChatClientData before it reaches Trigger.dev.
 */
export const AgentModelRequest = Schema.Struct({
  provider: Schema.optional(Schema.Literals(AGENT_PROVIDERS)),
  model: Schema.optional(Schema.String),
  reasoningEffort: Schema.optional(Schema.String),
});

export type AgentChatClientInput = typeof AgentModelRequest.Type;

/**
 * Server-trusted, per-turn context consumed by the durable chat agent.
 * Secrets in this shape must only be populated by the authenticated input
 * proxy; browser clientData is intentionally never trusted as this type.
 */
export interface AgentChatClientData extends ThreadRunContext, Record<string, unknown> {
  persistenceToken: string;
  model: AgentModelOptions<typeof AGENT_CHAT_TASK_ID>;
}
