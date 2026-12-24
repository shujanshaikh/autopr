import type { Approval, Message, Project, Thread } from "./records";

const SHOWN_IN_SEARCH = 50;

function activity({ run, lastRun }: Thread, waiting: boolean) {
  if (run) return waiting ? "needs_you" : "working";
  return lastRun?.outcome === "failed" ? "failed" : "idle";
}

const runView = ({ run, threadId }: Thread) => run && { status: run.status, runId: run.runId, assistantMessageId: run.assistantMessageId, threadId };

const pullRequestView = ({ pullRequest }: Thread) => pullRequest && {
  number: pullRequest.number,
  url: pullRequest.url,
  imported: { state: pullRequest.state, draft: pullRequest.draft },
};

export const threadRow = (thread: Thread, approvals: readonly Approval[]) => ({
  threadId: thread.threadId,
  projectId: thread.projectId,
  title: thread.title,
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  activity: activity(thread, approvals.length > 0),
  run: runView(thread),
  pinnedAt: thread.pinnedAt,
  unreadAt: thread.unreadAt,
  snoozedUntil: thread.snoozedUntil,
  settledOverride: thread.settledOverride,
  agentProvider: thread.agentProvider,
  baseBranch: thread.baseBranch,
  featureBranch: thread.featureBranch,
  pullRequest: pullRequestView(thread),
});

export const threadView = (thread: Thread, approvals: readonly Approval[]) => ({
  ...threadRow(thread, approvals),
  lastRun: thread.lastRun,
  agentModel: thread.agentModel,
  agentReasoningEffort: thread.agentReasoningEffort,
  gitStatusInvalidatedAt: thread.gitStatusInvalidatedAt,
  permissionMode: thread.permissionMode,
  remembered: thread.remembered.length,
  workDir: thread.workDir,
  worktree: thread.worktree !== undefined,
  approvals,
});

export const projectView = (project: Project) => ({
  projectId: project.projectId,
  repoFullName: project.repository ?? project.name,
  name: project.name,
  path: project.path,
  git: project.git,
  defaultBranch: project.defaultBranch,
  updatedAt: project.updatedAt,
  lastOpenedAt: project.lastOpenedAt,
});

const newestFirst = (left: Thread, right: Thread) => right.updatedAt - left.updatedAt;

const isRecent = (thread: Thread, settledBefore: number) =>
  thread.run !== undefined || (thread.settledOverride !== "settled" && (thread.updatedAt >= settledBefore || thread.settledOverride === "active" || thread.pinnedAt !== undefined));

export const recentThreads = (threads: readonly Thread[], settledBefore: number) =>
  threads.filter((thread) => isRecent(thread, settledBefore)).sort(newestFirst);

export const settledThreads = (threads: readonly Thread[], settledBefore: number) =>
  threads.filter((thread) => !isRecent(thread, settledBefore)).sort(newestFirst);

export const foundThreads = (threads: readonly Thread[], search: string) => {
  const wanted = search.trim().toLowerCase();
  return threads.filter(({ title }) => title.toLowerCase().includes(wanted)).sort(newestFirst).slice(0, SHOWN_IN_SEARCH);
};

function splitTurns(messages: readonly Message[]) {
  const at = Math.max(0, messages.findLastIndex(({ role }) => role === "user"));
  return { earlier: messages.slice(0, at), latest: messages.slice(at) };
}

export const latestTurn = (messages: readonly Message[]) => splitTurns(messages).latest;

export function earlierTurns(messages: readonly Message[], numItems: number) {
  const { earlier } = splitTurns(messages);
  return { page: earlier.slice(-numItems).reverse(), isDone: earlier.length <= numItems };
}

function costOf(metadata: unknown) {
  const usage = typeof metadata === "object" && metadata !== null && "usage" in metadata ? metadata.usage : undefined;
  const cost = typeof usage === "object" && usage !== null && "cost" in usage ? usage.cost : undefined;
  return typeof cost === "object" && cost !== null && "total" in cost && typeof cost.total === "number" ? cost.total : 0;
}

export const earlierCost = (messages: readonly Message[]) =>
  ({ total: splitTurns(messages).earlier.reduce((total, { metadata }) => total + costOf(metadata), 0) });
