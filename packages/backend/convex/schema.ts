import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import { messageRoleValidator, runIssueValidator } from "./lib/agentRun";
import { automationRunValidator, automationStatusValidator, automationTriggerValidator } from "./lib/automation";
import { autopilotStateValidator } from "./lib/autopilot";
import { pilotStateValidator } from "./lib/pilot";
import { driveVersionActionValidator, repoSkillValidator } from "./lib/driveValidators";
import { gitStatusInvalidationReasonValidator, threadGitStatusValidator } from "./lib/gitStatus";
import { agentRunMetricValidator, pullRequestCiOutcomeValidator } from "./lib/modelScorecard";
import {
  gitMutationActionValidator,
  gitWorkflowActionValidator,
  gitWorkflowFailureValidator,
  gitWorkflowPhaseResultValidator,
  gitWorkflowPhaseValidator,
  gitWorkflowPushResultValidator,
} from "./lib/gitWorkflow";
import { agentProviderValidator, projectSettingsValidator, reasoningEffortValidator } from "./lib/projectSettings";
import {
  sandboxEnvironmentVariableValidator,
  sandboxRuntimeStatusValidator,
  sandboxStatusValidator,
} from "./lib/sandboxStatus";
import { setupSnapshotValidator } from "./lib/threadMachine";
import { workspaceModeValidator, worktreeStatusValidator } from "./lib/threadWorktree";
import { userPreferencesPatchFields } from "./lib/userPreferences";

export default defineSchema({
  projects: defineTable({
    agentSettings: v.optional(projectSettingsValidator),
    projectId: v.string(),
    authorId: v.string(),
    githubUrl: v.string(),
    cloneUrl: v.string(),
    repoFullName: v.string(),
    repoOwner: v.string(),
    repoName: v.string(),
    repoBranch: v.optional(v.string()),
    githubProvider: v.optional(v.union(v.literal("oauth"))),
    githubRepositoryId: v.optional(v.number()),
    defaultBranch: v.optional(v.string()),
    currentBranch: v.optional(v.string()),
    branchSwitchStatus: v.optional(v.union(v.literal("idle"), v.literal("switching"), v.literal("failed"))),
    branchSwitchError: v.optional(v.string()),
    branchSwitchedAt: v.optional(v.number()),
    sandboxCacheKey: v.string(),
    sandboxId: v.optional(v.string()),
    sandboxName: v.optional(v.string()),
    sandboxWorkDir: v.optional(v.string()),
    sandboxStatus: v.optional(sandboxStatusValidator),
    sandboxRuntimeStatus: v.optional(sandboxRuntimeStatusValidator),
    sandboxRuntimeCheckedAt: v.optional(v.number()),
    sandboxError: v.optional(v.string()),
    sandboxEnvironmentVariables: v.optional(v.array(sandboxEnvironmentVariableValidator)),
    sandboxEnvironmentRevision: v.optional(v.number()),
    sandboxEnvironmentUpdateLock: v.optional(v.object({
      operationId: v.string(),
      expiresAt: v.number(),
    })),
    baseMachineLeases: v.optional(v.record(v.string(), v.number())),
    setupSnapshot: v.optional(v.object({
      ...setupSnapshotValidator.fields,
      baseBranch: v.optional(v.string()),
      baseSha: v.optional(v.string()),
    })),
    setupSnapshotCheckedAt: v.optional(v.number()),
    setupSnapshotBuild: v.optional(v.object({
      attemptId: v.string(),
      startedAt: v.number(),
    })),
    repoSkills: v.optional(v.array(repoSkillValidator)),
    createdAt: v.number(),
    updatedAt: v.number(),
    lastOpenedAt: v.optional(v.number()),
  })
    .index("by_author", ["authorId"])
    .index("by_author_repo", ["authorId", "repoFullName"])
    .index("by_project_id", ["projectId"]),

  projectEnvironments: defineTable({
    projectId: v.string(),
    ciphertext: v.string(),
  }).index("by_project_id", ["projectId"]),

  threadEnvironments: defineTable({
    threadId: v.string(),
    projectId: v.string(),
    ciphertext: v.string(),
  })
    .index("by_thread_id", ["threadId"])
    .index("by_project_id", ["projectId"]),

  agentRunMetrics: defineTable({
    ...agentRunMetricValidator.fields,
    userId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    assistantMessageId: v.string(),
    createdAt: v.number(),
  })
    .index("by_user_role_created", ["userId", "role", "createdAt"])
    .index("by_assistant_message", ["assistantMessageId"]),

  sandboxCosts: defineTable({
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.optional(v.string()),
    sandboxId: v.string(),
    sandboxName: v.optional(v.string()),
    repoFullName: v.optional(v.string()),
    status: v.union(v.literal("active"), v.literal("pending_finalization"), v.literal("finalized")),
    latestTotalPrice: v.optional(v.number()),
    finalTotalPrice: v.optional(v.number()),
    currency: v.optional(v.string()),
    sandboxCreatedAt: v.number(),
    deletedAt: v.optional(v.number()),
    lastSyncedAt: v.optional(v.number()),
    finalizedAt: v.optional(v.number()),
    syncError: v.optional(v.string()),
    finalizationAttempts: v.number(),
    nextSyncAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_author", ["authorId"])
    .index("by_sandbox_id", ["sandboxId"])
    .index("by_author_status", ["authorId", "status"])
    .index("by_next_sync", ["nextSyncAt"]),

  userSettings: defineTable({
    authorId: v.string(),
    demoRecordingExperimentEnabled: v.optional(v.boolean()),
    favoriteModelKeys: v.optional(v.array(v.string())),
    ...userPreferencesPatchFields,
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_author", ["authorId"]),

  threads: defineTable({
    threadId: v.string(),
    projectId: v.string(),
    authorId: v.string(),
    title: v.string(),
    sandboxEnvironmentVariables: v.optional(v.array(sandboxEnvironmentVariableValidator)),
    sandboxEnvironmentRevision: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    pinnedAt: v.optional(v.number()),
    unreadAt: v.optional(v.number()),
    snoozedUntil: v.optional(v.number()),
    settledOverride: v.optional(v.union(v.literal("settled"), v.literal("active"))),
    settledAt: v.optional(v.number()),
    currentRunId: v.optional(v.string()),
    currentRunTransport: v.optional(v.union(v.literal("task"), v.literal("session"))),
    agentProvider: v.optional(agentProviderValidator),
    agentModel: v.optional(v.string()),
    agentReasoningEffort: v.optional(reasoningEffortValidator),
    agentSettings: v.optional(projectSettingsValidator),
    isLive: v.optional(v.boolean()),
    triggerSessionCreatedAt: v.optional(v.number()),
    triggerSessionLastEventId: v.optional(v.string()),
    agentSessionPersistenceTokenHashes: v.optional(v.array(v.string())),
    agentRunIssue: v.optional(runIssueValidator),
    workflowIssue: v.optional(v.object({
      workflowRunId: v.string(),
      stepName: v.optional(v.string()),
      attempt: v.optional(v.number()),
      retryCount: v.optional(v.number()),
      message: v.string(),
      errorStack: v.optional(v.string()),
      occurredAt: v.number(),
    })),
    demoEnabled: v.optional(v.boolean()),
    workspaceMode: v.optional(workspaceModeValidator),
    baseBranch: v.optional(v.string()),
    featureBranch: v.optional(v.string()),
    worktreePath: v.optional(v.string()),
    headSha: v.optional(v.string()),
    upstreamBranch: v.optional(v.string()),
    worktreeStatus: v.optional(worktreeStatusValidator),
    worktreeError: v.optional(v.string()),
    worktreeUpdatedAt: v.optional(v.number()),
    worktreeProvisionAttemptId: v.optional(v.string()),
    sandboxId: v.optional(v.string()),
    harnessEnvHash: v.optional(v.any()),
    mcpTokenHash: v.optional(v.any()),
    conversationId: v.optional(v.any()),
    conversationKey: v.optional(v.any()),
    harnessPrompt: v.optional(v.any()),
    activeTurn: v.optional(v.object({ runId: v.string(), assistantMessageId: v.string(), stopped: v.optional(v.boolean()) })),
    sandboxRuntimeStatus: v.optional(sandboxRuntimeStatusValidator),
    sandboxLastActiveAt: v.optional(v.number()),
    sandboxDeletionClaim: v.optional(v.object({
      attemptId: v.string(),
      expiresAt: v.number(),
    })),
    sandboxSyncClaimedAt: v.optional(v.number()),
    sandboxSync: v.optional(v.union(v.literal("base"), v.literal("restore"))),
    pullRequestStatus: v.optional(v.union(v.literal("idle"), v.literal("creating"), v.literal("created"), v.literal("failed"))),
    pullRequestUrl: v.optional(v.string()),
    pullRequestNumber: v.optional(v.number()),
    pullRequestBranch: v.optional(v.string()),
    pullRequestError: v.optional(v.string()),
    pullRequestCreatedAt: v.optional(v.number()),
    pullRequestCiOutcome: v.optional(pullRequestCiOutcomeValidator),
    githubPullRequestTitle: v.optional(v.string()),
    githubPullRequestAuthor: v.optional(v.string()),
    githubPullRequestState: v.optional(v.union(v.literal("open"), v.literal("closed"), v.literal("merged"))),
    githubPullRequestDraft: v.optional(v.boolean()),
    githubPullRequestHeadRepositoryId: v.optional(v.number()),
    githubPullRequestHeadRepository: v.optional(v.string()),
    githubPullRequestHeadCloneUrl: v.optional(v.string()),
    githubPullRequestHeadBranch: v.optional(v.string()),
    githubPullRequestHeadSha: v.optional(v.string()),
    githubPullRequestHeadCanPush: v.optional(v.boolean()),
    githubPullRequestBaseRepositoryId: v.optional(v.number()),
    githubPullRequestBaseRepository: v.optional(v.string()),
    githubPullRequestBaseCloneUrl: v.optional(v.string()),
    githubPullRequestBaseBranch: v.optional(v.string()),
    githubPullRequestIsFork: v.optional(v.boolean()),
    commitStatus: v.optional(v.union(v.literal("committed"), v.literal("pushed"))),
    commitBranch: v.optional(v.string()),
    commitSha: v.optional(v.string()),
    commitMessage: v.optional(v.string()),
    committedAt: v.optional(v.number()),
    gitMutationId: v.optional(v.string()),
    gitMutationAction: v.optional(gitMutationActionValidator),
    gitMutationStartedAt: v.optional(v.number()),
    gitStatus: v.optional(threadGitStatusValidator),
    gitStatusInvalidatedAt: v.optional(v.number()),
    gitStatusInvalidationReason: v.optional(gitStatusInvalidationReasonValidator),
    autopilot: v.optional(autopilotStateValidator),
    runReservation: v.optional(v.object({ assistantMessageId: v.string(), expiresAt: v.number() })),
    lastFinishedRunId: v.optional(v.string()),
    parentThreadId: v.optional(v.string()),
    driveFullAt: v.optional(v.number()),
    pilot: v.optional(pilotStateValidator),
    pilotThreadId: v.optional(v.string()),
    crewReportAt: v.optional(v.number()),
  })
    .index("by_thread_id", ["threadId"])
    .index("by_parent", ["parentThreadId"])
    .index("by_pilot", ["pilotThreadId"])
    .index("by_project", ["projectId"])
    .index("by_author", ["authorId"])
    .index("by_author_project", ["authorId", "projectId"])
    .index("by_author_project_pull_request", ["authorId", "projectId", "pullRequestNumber"])
    .index("by_author_project_git_status_pull_request", ["authorId", "projectId", "gitStatus.pullRequest.number"])
    .index("by_author_project_feature_branch", ["authorId", "projectId", "featureBranch"])
    .index("by_sandbox_last_active", ["sandboxLastActiveAt"])
    .index("by_autopilot_pull_request", ["autopilot.pullRequestKey"]),

  automations: defineTable({
    automationId: v.string(),
    threadId: v.string(),
    projectId: v.string(),
    authorId: v.string(),
    name: v.string(),
    trigger: automationTriggerValidator,
    timezone: v.string(),
    expiresAt: v.optional(v.number()),
    code: v.string(),
    status: automationStatusValidator,
    revision: v.number(),
    state: v.string(),
    nextRunAt: v.optional(v.number()),
    pausedReason: v.optional(v.string()),
    pending: v.optional(v.object({ prompt: v.string(), done: v.boolean() })),
    runCount: v.number(),
    failures: v.number(),
    promptedAt: v.array(v.number()),
    runs: v.array(automationRunValidator),
    createdAt: v.number(),
  })
    .index("by_automation_id", ["automationId"])
    .index("by_thread", ["threadId"])
    .index("by_project", ["projectId"])
    .index("by_author", ["authorId"])
    .index("by_next_run", ["nextRunAt"]),

  gitOperations: defineTable({
    operationId: v.string(),
    threadId: v.string(),
    projectId: v.string(),
    authorId: v.string(),
    requestedAction: gitWorkflowActionValidator,
    status: v.union(v.literal("running"), v.literal("succeeded"), v.literal("failed")),
    currentPhase: v.optional(gitWorkflowPhaseValidator),
    phaseResults: v.array(gitWorkflowPhaseResultValidator),
    commitMessage: v.optional(v.string()),
    pullRequestTitle: v.optional(v.string()),
    pullRequestBody: v.optional(v.string()),
    pullRequestDraft: v.optional(v.boolean()),
    commitSha: v.optional(v.string()),
    branch: v.optional(v.string()),
    baseBranch: v.optional(v.string()),
    pushResult: v.optional(gitWorkflowPushResultValidator),
    pullRequestNumber: v.optional(v.number()),
    pullRequestUrl: v.optional(v.string()),
    failure: v.optional(gitWorkflowFailureValidator),
    attempt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_operation_id", ["operationId"])
    .index("by_thread_created", ["threadId", "createdAt"])
    .index("by_author", ["authorId"]),

  messages: defineTable({
    threadId: v.string(),
    projectId: v.string(),
    authorId: v.string(),
    messageId: v.string(),
    role: messageRoleValidator,
    parts: v.array(v.any()),
    partsR2Key: v.optional(v.string()),
    partsBlobContentType: v.optional(v.string()),
    partsBlobSizeBytes: v.optional(v.number()),
    partsBlobSha256: v.optional(v.string()),
    agentPersistenceTokenHash: v.optional(v.string()),
    metadata: v.optional(v.any()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_thread", ["threadId"])
    .index("by_thread_message_id", ["threadId", "messageId"])
    .index("by_thread_role_created", ["threadId", "role", "createdAt"])
    .index("by_message_id", ["messageId"])
    .index("by_project", ["projectId"]),

  uploadedImages: defineTable({
    authorId: v.string(),
    key: v.string(),
    bucket: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_author", ["authorId"]),

  recordingArtifacts: defineTable({
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    recordingId: v.string(),
    r2Key: v.optional(v.string()),
    sourceFileName: v.optional(v.string()),
    contentType: v.optional(v.string()),
    sizeBytes: v.optional(v.number()),
    durationSeconds: v.optional(v.number()),
    status: v.union(v.literal("uploading"), v.literal("uploaded"), v.literal("failed")),
    error: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    uploadedAt: v.optional(v.number()),
    uploadAttemptId: v.optional(v.string()),
  })
    .index("by_thread_recording", ["threadId", "recordingId"])
    .index("by_project", ["projectId"])
    .index("by_author", ["authorId"]),

  driveFiles: defineTable({
    authorId: v.string(),
    drive: v.string(),
    path: v.string(),
    r2Key: v.string(),
    sizeBytes: v.number(),
    contentType: v.optional(v.string()),
    skillName: v.optional(v.string()),
    skillDescription: v.optional(v.string()),
    updatedByThreadId: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_author_drive_path", ["authorId", "drive", "path"])
    .index("by_r2_key", ["r2Key"]),

  driveVersions: defineTable({
    authorId: v.string(),
    drive: v.string(),
    path: v.string(),
    action: driveVersionActionValidator,
    r2Key: v.string(),
    sizeBytes: v.number(),
    threadId: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_author_drive_created", ["authorId", "drive", "createdAt"])
    .index("by_created", ["createdAt"])
    .index("by_r2_key", ["r2Key"]),
});
