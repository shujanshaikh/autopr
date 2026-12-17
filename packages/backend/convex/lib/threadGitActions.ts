import type { ThreadGitStatus } from "./gitStatus";
import type { GitWorkflowAction } from "./gitWorkflow";

export type ThreadGitAction = GitWorkflowAction | "pull" | "view_pr";

export interface ThreadGitActionAvailability {
  enabled: boolean;
  reason?: string;
}

export interface ThreadGitActionResolution {
  primaryAction: ThreadGitAction | null;
  primaryLabel: string;
  primaryReason?: string;
  actions: Record<ThreadGitAction, ThreadGitActionAvailability>;
}

export const threadGitActionLabels: Record<ThreadGitAction, string> = {
  commit: "Commit",
  push: "Push",
  create_pr: "Create PR",
  commit_push: "Commit & push",
  push_create_pr: "Push & create PR",
  commit_push_create_pr: "Commit, push & create PR",
  pull: "Update branch",
  view_pr: "View PR",
};

export const threadGitActions = Object.keys(threadGitActionLabels) as ThreadGitAction[];

const disabled = (reason: string): ThreadGitActionAvailability => ({ enabled: false, reason });
const enabled = (): ThreadGitActionAvailability => ({ enabled: true });

function allDisabled(reason: string): Record<ThreadGitAction, ThreadGitActionAvailability> {
  return Object.fromEntries(threadGitActions.map((action) => [action, disabled(reason)])) as Record<
    ThreadGitAction,
    ThreadGitActionAvailability
  >;
}

function unavailableResolution(label: string, reason: string): ThreadGitActionResolution {
  return {
    primaryAction: null,
    primaryLabel: label,
    primaryReason: reason,
    actions: allDisabled(reason),
  };
}

export function resolveThreadGitActions(status?: ThreadGitStatus | null): ThreadGitActionResolution {
  if (!status) {
    return unavailableResolution("Checking Git…", "Git status is still loading.");
  }

  if (!status.isRepo) {
    return unavailableResolution("Git unavailable", "This workspace is not a Git repository.");
  }

  const pullRequest = status.pullRequest;
  const hasPullRequest = Boolean(pullRequest?.url);
  const ahead = status.aheadCount ?? 0;
  const behind = status.behindCount ?? 0;
  const aheadOfBase = status.aheadOfBaseCount ?? 0;
  const hasLocalCommits = ahead > 0 || (!status.hasUpstream && aheadOfBase > 0);
  const differsFromBase = status.hasWorkingTreeChanges || aheadOfBase > 0;
  const pullRequestExists = disabled(
    `Pull request ${pullRequest?.number ? `#${pullRequest.number} ` : ""}already exists for this branch.`,
  );
  const remoteUnavailable = !status.hasRemote || status.remoteStatus === "unavailable";
  const remoteReason = !status.hasRemote
    ? "No Git remote is configured for this branch."
    : status.remoteError?.message || "The Git remote is currently unavailable.";
  const actions = allDisabled("This action is not available for the current Git state.");

  actions.view_pr = hasPullRequest
    ? enabled()
    : disabled("No pull request exists for this branch yet.");

  if (status.detachedHead || !status.currentBranch) {
    const reason = "A named branch is required before Git changes can be committed, pushed, or opened as a PR.";
    for (const action of threadGitActions) {
      if (action !== "view_pr") actions[action] = disabled(reason);
    }
    return {
      primaryAction: null,
      primaryLabel: "Branch required",
      primaryReason: reason,
      actions,
    };
  }

  if (status.diverged === true || (ahead > 0 && behind > 0)) {
    const reason = "The local and remote branches have diverged. Merge or rebase them manually before continuing.";
    for (const action of threadGitActions) {
      if (action !== "view_pr") actions[action] = disabled(reason);
    }
    return {
      primaryAction: null,
      primaryLabel: "Resolve divergence",
      primaryReason: reason,
      actions,
    };
  }

  const behindReason = status.hasWorkingTreeChanges
    ? "Commit or stash the working-tree changes before updating the branch."
    : "The branch is not behind its upstream.";

  actions.commit = status.hasWorkingTreeChanges
    ? behind > 0
      ? disabled("Update the branch before creating another local commit.")
      : enabled()
    : disabled("There are no working-tree changes to commit.");

  actions.commit_push = status.hasWorkingTreeChanges
    ? behind > 0
      ? disabled("Update the branch before committing and pushing.")
      : remoteUnavailable
        ? disabled(remoteReason)
        : enabled()
    : disabled("There are no working-tree changes to commit.");

  actions.commit_push_create_pr = hasPullRequest
    ? pullRequestExists
    : status.hasWorkingTreeChanges
      ? behind > 0
        ? disabled("Update the branch before committing, pushing, and creating a pull request.")
        : remoteUnavailable
          ? disabled(remoteReason)
          : enabled()
      : disabled("There are no working-tree changes to commit.");

  actions.push = hasLocalCommits
    ? behind > 0
      ? disabled("Update the branch before pushing local commits.")
      : remoteUnavailable
        ? disabled(remoteReason)
        : enabled()
    : disabled("There are no local commits to push.");

  actions.push_create_pr = hasPullRequest
    ? pullRequestExists
    : hasLocalCommits
      ? behind > 0
        ? disabled("Update the branch before pushing and creating a pull request.")
        : remoteUnavailable
          ? disabled(remoteReason)
          : enabled()
      : disabled("There are no local commits to push.");

  actions.pull = behind > 0
    ? status.hasWorkingTreeChanges
      ? disabled(behindReason)
      : !status.hasUpstream
        ? disabled("This branch has no upstream branch to update from.")
        : remoteUnavailable
          ? disabled(remoteReason)
          : enabled()
    : disabled(behindReason);

  const branchIsPushed = Boolean(status.remoteHeadSha && status.remoteHeadSha === status.localHeadSha);
  actions.create_pr = hasPullRequest
    ? pullRequestExists
    : status.hasWorkingTreeChanges
      ? disabled("Commit and push the working-tree changes before creating a pull request.")
      : hasLocalCommits || !branchIsPushed
        ? disabled("Push the current commit before creating a pull request.")
        : !differsFromBase
          ? disabled(`This branch does not differ from ${status.baseBranch}.`)
          : behind > 0
            ? disabled("Update the branch before creating a pull request.")
            : remoteUnavailable
              ? disabled(remoteReason)
              : enabled();

  const onBaseBranch = status.currentBranch === status.baseBranch;
  if (onBaseBranch) {
    const reason = `This thread works directly on ${status.baseBranch}, so there is no other branch to open a pull request into.`;
    actions.create_pr = disabled(reason);
    actions.push_create_pr = disabled(reason);
    actions.commit_push_create_pr = disabled(reason);
  }
  const pushesWithoutNewPullRequest = hasPullRequest || onBaseBranch;

  if (behind > 0) {
    return {
      primaryAction: "pull",
      primaryLabel: "Update branch",
      primaryReason: actions.pull.reason,
      actions,
    };
  }

  if (status.hasWorkingTreeChanges) {
    const primaryAction = pushesWithoutNewPullRequest ? "commit_push" : "commit_push_create_pr";
    return {
      primaryAction,
      primaryLabel: threadGitActionLabels[primaryAction],
      primaryReason: actions[primaryAction].reason,
      actions,
    };
  }

  if (hasLocalCommits) {
    const primaryAction = pushesWithoutNewPullRequest ? "push" : "push_create_pr";
    return {
      primaryAction,
      primaryLabel: threadGitActionLabels[primaryAction],
      primaryReason: actions[primaryAction].reason,
      actions,
    };
  }

  if (hasPullRequest) {
    return {
      primaryAction: "view_pr",
      primaryLabel: "View PR",
      actions,
    };
  }

  if (aheadOfBase > 0 && !onBaseBranch) {
    return {
      primaryAction: "create_pr",
      primaryLabel: "Create PR",
      primaryReason: actions.create_pr.reason,
      actions,
    };
  }

  const reason = `This branch is synchronized and does not differ from ${status.baseBranch}.`;
  return {
    primaryAction: null,
    primaryLabel: "No Git changes",
    primaryReason: reason,
    actions,
  };
}
