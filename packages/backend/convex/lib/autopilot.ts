import { activeRun } from "@autopr/shared/thread-run";
import { type Infer, v } from "convex/values";

import type { Doc } from "../_generated/dataModel";

export const AUTOPILOT_MAX_TURNS_PER_HEAD = 3;
export const AUTOPILOT_MAX_AUTOMATIC_TURNS = 6;
const MAX_HANDLED_WAKE_KEYS = 20;
const MAX_REVIEW_ATTEMPTS_PER_HEAD = 2;
export const AUTOPILOT_REVIEW_TIMEOUT_MS = 25 * 60 * 1_000;
export const AUTOPR_REVIEW_MARKER = "<!-- autopr-review-agent -->";

export const autopilotWakeKindValidator = v.union(v.literal("conflict"), v.literal("ci"), v.literal("review"));

export const pullRequestReadinessValidator = v.union(
  v.object({ status: v.literal("done") }),
  v.object({ status: v.literal("closed") }),
  v.object({ status: v.literal("review_failed") }),
  v.object({
    status: v.literal("waiting"),
    reason: v.union(v.literal("checks"), v.literal("review"), v.literal("mergeability")),
  }),
  v.object({ status: v.literal("needs_fix"), reason: autopilotWakeKindValidator }),
);

export const autopilotWakeCandidateValidator = v.object({
  kind: autopilotWakeKindValidator,
  key: v.string(),
  feedbackCursor: v.optional(v.string()),
});

export const reviewFindingValidator = v.object({
  path: v.optional(v.string()),
  line: v.optional(v.number()),
  body: v.string(),
});

export const reviewAgentStateValidator = v.object({
  headSha: v.string(),
  status: v.union(v.literal("running"), v.literal("clean"), v.literal("blocking"), v.literal("failed")),
  attempts: v.number(),
  findings: v.array(reviewFindingValidator),
  updatedAt: v.number(),
});

export const autopilotStateValidator = v.object({
  enabled: v.boolean(),
  pullRequestKey: v.string(),
  organizationId: v.optional(v.string()),
  readiness: v.optional(pullRequestReadinessValidator),
  headSha: v.optional(v.string()),
  needsUser: v.optional(v.boolean()),
  pendingWake: v.optional(v.boolean()),
  wakeGeneration: v.optional(v.number()),
  handledWakeKeys: v.array(v.string()),
  feedbackCursor: v.string(),
  turns: v.number(),
  turnsHeadSha: v.optional(v.string()),
  automaticTurns: v.number(),
  automaticAssistantMessageId: v.optional(v.string()),
  stoppedRunId: v.optional(v.string()),
  review: v.optional(reviewAgentStateValidator),
  updatedAt: v.number(),
});

export type AutopilotWakeKind = Infer<typeof autopilotWakeKindValidator>;
export type PullRequestReadiness = Infer<typeof pullRequestReadinessValidator>;
export type AutopilotWakeCandidate = Infer<typeof autopilotWakeCandidateValidator>;
export type AutopilotState = Infer<typeof autopilotStateValidator>;
export type ReviewAgentState = Infer<typeof reviewAgentStateValidator>;
export type ReviewFinding = Infer<typeof reviewFindingValidator>;
export type ReviewAgentVerdict = "clean" | "blocking" | "pending" | "failed";

export function reviewAttemptFailed(review: ReviewAgentState, now: number) {
  return review.status === "failed"
    || (review.status === "running" && now - review.updatedAt >= AUTOPILOT_REVIEW_TIMEOUT_MS);
}

export function reviewAgentVerdict(review: ReviewAgentState | undefined, headSha: string, now = Date.now()): ReviewAgentVerdict {
  if (review?.headSha !== headSha) return "pending";
  if (review.status === "clean" || review.status === "blocking") return review.status;
  return review.attempts >= MAX_REVIEW_ATTEMPTS_PER_HEAD && reviewAttemptFailed(review, now) ? "failed" : "pending";
}

export function shouldRequestReview(review: ReviewAgentState | undefined, headSha: string, now: number) {
  if (review?.headSha !== headSha) return true;
  return review.attempts < MAX_REVIEW_ATTEMPTS_PER_HEAD && reviewAttemptFailed(review, now);
}

export function isCurrentReviewClaim(state: AutopilotState | undefined, claim: { headSha: string; claimedAt: number }) {
  return state?.enabled && state.headSha === claim.headSha && state.review?.headSha === claim.headSha
    && state.review.status === "running" && state.review.updatedAt === claim.claimedAt;
}

export function isCurrentWakeClaim(state: AutopilotState, key: string, wakeGeneration: number | undefined) {
  return state.enabled && state.wakeGeneration === wakeGeneration && state.handledWakeKeys.includes(key);
}

export interface PullRequestSnapshot {
  state: "open" | "closed" | "merged";
  mergeable: boolean | null;
  checks: { failed: number; pending: number; truncated: boolean };
  unresolvedReviewThreads: number;
  changesRequested: boolean;
  reviewAgent: ReviewAgentVerdict;
}

export function pullRequestKey(repository: string, number: number) {
  return `${repository.toLowerCase()}#${number}`;
}

export function parsePullRequestKey(key: string) {
  const separator = key.lastIndexOf("#");
  return { repository: key.slice(0, separator), number: Number(key.slice(separator + 1)) };
}

export function initialAutopilotState(options: {
  enabled: boolean;
  repository: string;
  pullRequestNumber: number;
  organizationId?: string;
  now: number;
}): AutopilotState {
  return {
    enabled: options.enabled,
    pullRequestKey: pullRequestKey(options.repository, options.pullRequestNumber),
    organizationId: options.organizationId,
    handledWakeKeys: [],
    feedbackCursor: new Date(options.now).toISOString(),
    turns: 0,
    automaticTurns: 0,
    updatedAt: options.now,
  };
}

export function pullRequestReadiness(snapshot: PullRequestSnapshot): PullRequestReadiness {
  if (snapshot.state === "merged") return { status: "done" };
  if (snapshot.state === "closed") return { status: "closed" };
  if (snapshot.reviewAgent === "failed") return { status: "review_failed" };
  if (snapshot.mergeable === false) return { status: "needs_fix", reason: "conflict" };
  if (snapshot.checks.failed > 0) return { status: "needs_fix", reason: "ci" };
  if (snapshot.changesRequested || snapshot.unresolvedReviewThreads > 0 || snapshot.reviewAgent === "blocking") {
    return { status: "needs_fix", reason: "review" };
  }
  if (snapshot.checks.pending > 0 || snapshot.checks.truncated) return { status: "waiting", reason: "checks" };
  if (snapshot.reviewAgent === "pending") return { status: "waiting", reason: "review" };
  if (snapshot.mergeable === null) return { status: "waiting", reason: "mergeability" };
  return { status: "done" };
}

export function autopilotWakeCandidates(options: {
  readiness: PullRequestReadiness;
  headSha: string;
  reviewAgentBlocking?: boolean;
  newestFeedback?: { id: string; createdAt: string };
}): AutopilotWakeCandidate[] {
  const { readiness, headSha, newestFeedback } = options;
  const candidates: AutopilotWakeCandidate[] = [];
  if (readiness.status === "needs_fix" && readiness.reason !== "review") {
    candidates.push({ kind: readiness.reason, key: `${readiness.reason}:${headSha}` });
  }
  if (options.reviewAgentBlocking) {
    candidates.push({ kind: "review", key: `review-agent:${headSha}` });
  }
  if (newestFeedback) {
    candidates.push({ kind: "review", key: `review:${newestFeedback.id}`, feedbackCursor: newestFeedback.createdAt });
  }
  return candidates;
}

export type AutopilotDecision =
  | { action: "none" }
  | { action: "queue" }
  | { action: "needs_user" }
  | { action: "start"; wake: AutopilotWakeCandidate };

export function decideAutopilotWake(state: AutopilotState, observation: {
  headSha: string;
  readiness: PullRequestReadiness;
  candidates: readonly AutopilotWakeCandidate[];
  runActive: boolean;
}): AutopilotDecision {
  if (!state.enabled) return { action: "none" };
  if (observation.readiness.status === "review_failed") return { action: "needs_user" };
  if (state.needsUser && state.headSha === observation.headSha) return { action: "none" };
  if (observation.readiness.status === "done" || observation.readiness.status === "closed") return { action: "none" };
  const wake = observation.candidates.find((candidate) => !state.handledWakeKeys.includes(candidate.key));
  if (!wake) return { action: "none" };
  if (observation.runActive) return { action: "queue" };
  const turnsOnHead = state.turnsHeadSha === observation.headSha ? state.turns : 0;
  if (turnsOnHead >= AUTOPILOT_MAX_TURNS_PER_HEAD || state.automaticTurns >= AUTOPILOT_MAX_AUTOMATIC_TURNS) {
    return { action: "needs_user" };
  }
  return { action: "start", wake };
}

export function observedAutopilotState(state: AutopilotState, observation: {
  headSha: string;
  readiness: PullRequestReadiness;
  decision: AutopilotDecision;
  now: number;
}): AutopilotState {
  const { decision, headSha } = observation;
  const headMoved = state.headSha !== undefined && state.headSha !== headSha;
  const { review } = state;
  const next: AutopilotState = {
    ...state,
    readiness: observation.readiness,
    headSha,
    needsUser: decision.action === "needs_user" || (state.needsUser && !headMoved) || undefined,
    pendingWake: decision.action === "queue" || undefined,
    review: observation.readiness.status === "review_failed" && review?.headSha === headSha && review.status === "running"
      && reviewAttemptFailed(review, observation.now)
      ? { ...review, status: "failed", updatedAt: observation.now }
      : review,
    updatedAt: observation.now,
  };
  if (decision.action !== "start") return next;
  const turnsOnHead = state.turnsHeadSha === headSha ? state.turns : 0;
  return {
    ...next,
    handledWakeKeys: [...state.handledWakeKeys, decision.wake.key].slice(-MAX_HANDLED_WAKE_KEYS),
    turns: turnsOnHead + 1,
    turnsHeadSha: headSha,
    automaticTurns: state.automaticTurns + 1,
  };
}

export const runOutcomeValidator = v.union(v.literal("succeeded"), v.literal("failed"), v.literal("cancelled"));
export type RunOutcome = Infer<typeof runOutcomeValidator>;

export function autopilotPublishOperationId(runId: string) {
  return `autopilot-${runId}`;
}

export function isStoppedAutomaticRun(thread: Doc<"threads">, runId: string | undefined) {
  const run = activeRun(thread);
  return run?.stopped === true && run.runId === runId && run.assistantMessageId === thread.autopilot?.automaticAssistantMessageId;
}

export function autopilotFollowUp(thread: Doc<"threads">, run: {
  runId: string;
  outcome: RunOutcome;
  assistantMessageId?: string;
  canPublish: boolean;
}) {
  const state = thread.autopilot;
  if (!state?.enabled) return null;
  const { runId } = run;
  if (run.outcome === "succeeded" && state.stoppedRunId === runId) return null;
  const automaticRun = run.assistantMessageId !== undefined && state.automaticAssistantMessageId === run.assistantMessageId;
  if (run.outcome === "cancelled" && (automaticRun || !state.pendingWake)) return null;
  const automatic = run.outcome === "succeeded" && run.canPublish && automaticRun;
  return automatic || (state.pendingWake && !isStoppedAutomaticRun(thread, runId))
    ? {
        threadId: thread.threadId,
        authorId: thread.authorId,
        organizationId: state.organizationId,
        pullRequestKey: state.pullRequestKey,
        runId,
        assistantMessageId: run.assistantMessageId,
        automatic,
      }
    : null;
}

export type AutopilotStatusTone = "neutral" | "success" | "warning" | "danger";

const readinessLabels = {
  done: { label: "Done", tone: "success" },
  closed: { label: "Closed", tone: "neutral" },
  checks: { label: "CI running", tone: "neutral" },
  reviewing: { label: "Reviewing", tone: "neutral" },
  review_failed: { label: "Review failed", tone: "danger" },
  mergeability: { label: "Checking merge", tone: "neutral" },
  conflict: { label: "Conflicts", tone: "warning" },
  ci: { label: "CI failing", tone: "warning" },
  review: { label: "Review open", tone: "warning" },
} satisfies Record<string, { label: string; tone: AutopilotStatusTone }>;

export function autopilotStatus(autopilot: Pick<AutopilotState, "enabled" | "needsUser" | "readiness"> | undefined): { label: string; tone: AutopilotStatusTone } | undefined {
  if (!autopilot) return undefined;
  if (!autopilot.enabled) return { label: "Autopilot off", tone: "neutral" };
  const readiness = autopilot.readiness;
  if (readiness?.status === "review_failed") return readinessLabels.review_failed;
  if (autopilot.needsUser) return { label: "Needs you", tone: "danger" };
  if (!readiness) return { label: "Watching", tone: "neutral" };
  if (readiness.status === "done" || readiness.status === "closed") return readinessLabels[readiness.status];
  return readiness.status === "waiting" && readiness.reason === "review"
    ? readinessLabels.reviewing
    : readinessLabels[readiness.reason];
}

export interface AutopilotWakeMetadata {
  readonly autopilot: { readonly kind: AutopilotWakeKind; readonly headSha: string };
}

export function isAutopilotWakeMetadata(metadata: unknown): metadata is AutopilotWakeMetadata {
  return typeof metadata === "object" && metadata !== null && "autopilot" in metadata;
}
