import { activeRun } from "@autopr/shared/thread-run";

import type { Doc } from "../_generated/dataModel";

export type ThreadActivity = "working" | "failed" | "needs_you" | "waiting" | "idle";

export function threadActivity(thread: Pick<Doc<"threads">, "run" | "lastRun" | "autopilot">): ThreadActivity {
  if (activeRun(thread)) return "working";
  if (thread.lastRun?.issue) return "failed";
  if (!thread.autopilot?.enabled) return "idle";
  if (thread.autopilot.needsUser) return "needs_you";
  return thread.autopilot.readiness?.status === "waiting" ? "waiting" : "idle";
}

export type PullRequestSignal = "checks" | "failing" | "ready";

export function pullRequestSignal(
  thread: Pick<Doc<"threads">, "pullRequest" | "gitStatus" | "gitStatusInvalidatedAt">,
): PullRequestSignal | undefined {
  const status = thread.gitStatus;
  const pullRequest = status?.pullRequest;
  if (!status || pullRequest?.state !== "open" || (thread.pullRequest?.imported && thread.pullRequest.imported.state !== "open")) {
    return undefined;
  }
  if ((thread.gitStatusInvalidatedAt ?? 0) > status.checkedAt) return undefined;
  const checks = pullRequest.checks;
  if (!checks || checks.total === 0) return undefined;
  if (checks.failed > 0) return "failing";
  if (checks.pending > 0) return "checks";
  if (checks.truncated || checks.passed === 0) return undefined;
  return pullRequest.draft ? undefined : "ready";
}

export function threadListRow(thread: Doc<"threads">) {
  const { pullRequest, autopilot, pilot } = thread;
  const activity = threadActivity(thread);
  return {
    threadId: thread.threadId,
    projectId: thread.projectId,
    deviceId: thread.deviceId,
    title: thread.title,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    run: thread.run,
    activity,
    pullRequestSignal: activity === "working" ? undefined : pullRequestSignal(thread),
    pinnedAt: thread.pinnedAt,
    unreadAt: thread.unreadAt,
    snoozedUntil: thread.snoozedUntil,
    settledOverride: thread.settledOverride,
    agentProvider: thread.agentProvider,
    baseBranch: thread.baseBranch,
    featureBranch: thread.featureBranch,
    worktreeStatus: thread.worktreeStatus,
    pullRequest: pullRequest && {
      number: pullRequest.number,
      url: pullRequest.url,
      imported: pullRequest.imported && { state: pullRequest.imported.state, draft: pullRequest.imported.draft },
    },
    autopilot: autopilot && {
      enabled: autopilot.enabled,
      needsUser: autopilot.needsUser,
      readiness: autopilot.readiness,
    },
    pilot: pilot && {
      face: pilot.face,
      archivedAt: pilot.archivedAt,
      needsYou: pilot.needsYou,
      automaticTurns: pilot.automaticTurns,
    },
    pilotThreadId: thread.pilotThreadId,
  };
}

export type ThreadListRow = ReturnType<typeof threadListRow>;
