import type { UIMessage } from "ai";
import { Schema } from "effect";

import { PERMISSION_MODES } from "./policy";

export const LOCAL_ID = "local_";

export const Project = Schema.Struct({
  projectId: Schema.String,
  name: Schema.String,
  path: Schema.String,
  git: Schema.Boolean,
  repository: Schema.optionalKey(Schema.String),
  defaultBranch: Schema.optionalKey(Schema.String),
  updatedAt: Schema.Finite,
  lastOpenedAt: Schema.Finite,
});
export type Project = typeof Project.Type;

const Run = Schema.Struct({
  status: Schema.Literal("running"),
  runId: Schema.String,
  assistantMessageId: Schema.String,
  startedAt: Schema.Finite,
});

const PullRequest = Schema.Struct({
  number: Schema.Finite,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["open", "closed", "merged", "unknown"]),
  draft: Schema.Boolean,
});
export type PullRequest = typeof PullRequest.Type;

export const Operation = Schema.Struct({
  operationId: Schema.String,
  requestedAction: Schema.String,
  status: Schema.Literals(["running", "succeeded", "failed"]),
  currentPhase: Schema.optional(Schema.String),
  commitMessage: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  commitSha: Schema.optional(Schema.String),
  pullRequestNumber: Schema.optional(Schema.Finite),
  pullRequestUrl: Schema.optional(Schema.String),
  failure: Schema.optional(Schema.Struct({ message: Schema.String, retryable: Schema.Boolean })),
});
export type Operation = typeof Operation.Type;

export const Thread = Schema.Struct({
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  workDir: Schema.String,
  worktree: Schema.optional(Schema.String),
  baseBranch: Schema.optional(Schema.String),
  featureBranch: Schema.optional(Schema.String),
  agentProvider: Schema.optional(Schema.Literals(["anthropic", "openai"])),
  agentModel: Schema.optional(Schema.String),
  agentReasoningEffort: Schema.optional(Schema.Literals(["none", "low", "medium", "high", "xhigh", "max"])),
  permissionMode: Schema.Literals(PERMISSION_MODES),
  remembered: Schema.Array(Schema.String),
  run: Schema.optional(Run),
  lastRun: Schema.optional(Schema.Struct({
    outcome: Schema.Literals(["succeeded", "failed", "cancelled"]),
    issue: Schema.optional(Schema.Struct({ runId: Schema.String, message: Schema.String, occurredAt: Schema.Finite })),
  })),
  operation: Schema.optional(Operation),
  pullRequest: Schema.optional(PullRequest),
  gitStatusInvalidatedAt: Schema.optional(Schema.Finite),
  pinnedAt: Schema.optional(Schema.Finite),
  unreadAt: Schema.optional(Schema.Finite),
  snoozedUntil: Schema.optional(Schema.Finite),
  settledOverride: Schema.optional(Schema.Literals(["settled", "active"])),
});
export type Thread = typeof Thread.Type;

export interface Message {
  readonly messageId: string;
  readonly role: "user" | "assistant";
  readonly parts: UIMessage["parts"];
  readonly metadata?: unknown;
  readonly createdAt: number;
}

const isPart = (value: unknown): value is UIMessage["parts"][number] =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

export const MessageRecord = Schema.Struct({
  messageId: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  parts: Schema.mutable(Schema.Array(Schema.declare(isPart))),
  metadata: Schema.optional(Schema.Unknown),
  createdAt: Schema.Finite,
});

export interface Approval {
  readonly id: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly title: string;
  readonly detail: string;
  readonly remember?: string | undefined;
}

