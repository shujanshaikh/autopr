import type { ThreadGitStatus as BackendThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { REASONING_EFFORTS } from "@autopr/backend/convex/lib/projectSettings";
import { Effect, Schema } from "effect";

const lenient = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(schema).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const HarnessKeyHint = lenient(Schema.Struct({ hint: Schema.String }));

const Effort = Schema.Literals(REASONING_EFFORTS);

const HarnessModels = Schema.Struct({
  defaultModel: Schema.optionalKey(Schema.String),
  utilityModel: Schema.optionalKey(Schema.String),
  models: Schema.Array(Schema.Struct({
    id: Schema.String,
    apiId: Schema.String,
    label: Schema.String,
    reasoningEfforts: Schema.Array(Effort),
    defaultReasoningEffort: Schema.optionalKey(Effort),
  })),
});

export const HarnessStatus = Schema.Struct({
  keys: Schema.Struct({ anthropic: HarnessKeyHint, openai: HarnessKeyHint }),
  catalog: Schema.NullOr(Schema.Struct({ anthropic: HarnessModels, openai: HarnessModels })),
});
export type HarnessStatus = typeof HarnessStatus.Type;

export const GitHubRepository = Schema.Struct({
  id: Schema.Number,
  fullName: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  htmlUrl: Schema.String,
  cloneUrl: Schema.String,
  defaultBranch: Schema.String,
  private: lenient(Schema.Boolean),
});
export type GitHubRepository = typeof GitHubRepository.Type;

export const GitHubBranch = Schema.Struct({
  name: Schema.String,
  sha: Schema.String,
  protected: lenient(Schema.Boolean),
});
export type GitHubBranch = typeof GitHubBranch.Type;

export const RepositoriesResponse = Schema.Struct({ repositories: Schema.Array(GitHubRepository) });
export const BranchesResponse = Schema.Struct({ branches: Schema.Array(GitHubBranch) });

export const CreatedProject = Schema.Struct({ projectId: Schema.String });

export const PullRequest = Schema.Struct({
  id: Schema.Number,
  number: Schema.Number,
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  htmlUrl: Schema.String,
  user: Schema.String,
  updatedAt: Schema.String,
  draft: Schema.Boolean,
  headRef: Schema.String,
  baseRef: Schema.String,
});
export type PullRequest = typeof PullRequest.Type;

export const PullsResponse = Schema.Struct({
  project: Schema.Struct({ projectId: Schema.String, repoFullName: Schema.String, githubUrl: Schema.String }),
  pulls: Schema.Array(PullRequest),
});

export const PullRequestPreview = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  author: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  draft: Schema.Boolean,
  htmlUrl: Schema.String,
  head: Schema.Struct({
    repositoryFullName: Schema.String,
    branch: Schema.String,
    sha: Schema.String,
    branchAvailable: Schema.Boolean,
    canPush: Schema.Boolean,
  }),
  base: Schema.Struct({ repositoryFullName: Schema.String, branch: Schema.String }),
  isFork: Schema.Boolean,
});
export type PullRequestPreview = typeof PullRequestPreview.Type;

export const ResolvedPullRequest = Schema.Struct({ pullRequest: PullRequestPreview });
export const OpenedThread = Schema.Struct({ threadId: Schema.String });

const GitChangedFile = Schema.Struct({
  path: Schema.String,
  originalPath: Schema.optionalKey(Schema.String),
  indexStatus: Schema.String,
  workingTreeStatus: Schema.String,
  additions: Schema.optionalKey(Schema.Number),
  deletions: Schema.optionalKey(Schema.Number),
});

export const ThreadGitStatus = Schema.Struct({
  isRepo: Schema.Boolean,
  currentBranch: Schema.optionalKey(Schema.String),
  detachedHead: Schema.Boolean,
  baseBranch: Schema.String,
  hasWorkingTreeChanges: Schema.Boolean,
  changedFiles: Schema.mutable(Schema.Array(GitChangedFile)),
  changedFilesTruncated: Schema.Boolean,
  hasRemote: Schema.Boolean,
  hasUpstream: Schema.Boolean,
  remoteStatus: Schema.Literals(["not_configured", "not_requested", "available", "unavailable"]),
  remoteError: Schema.optionalKey(Schema.Struct({ code: Schema.String, message: Schema.String })),
  aheadCount: Schema.NullOr(Schema.Number),
  behindCount: Schema.NullOr(Schema.Number),
  aheadOfBaseCount: Schema.NullOr(Schema.Number),
  diverged: Schema.NullOr(Schema.Boolean),
  localHeadSha: Schema.optionalKey(Schema.String),
  remoteHeadSha: Schema.optionalKey(Schema.String),
  pullRequest: Schema.optionalKey(Schema.Struct({
    number: Schema.Number,
    title: Schema.String,
    url: Schema.String,
    state: Schema.Literals(["open", "closed", "merged", "unknown"]),
    draft: Schema.Boolean,
    headSha: Schema.optionalKey(Schema.String),
    checks: Schema.optionalKey(Schema.Struct({
      headSha: Schema.String,
      total: Schema.Number,
      passed: Schema.Number,
      failed: Schema.Number,
      pending: Schema.Number,
      neutral: Schema.Number,
      truncated: Schema.Boolean,
      failedNames: Schema.mutable(Schema.Array(Schema.String)),
    })),
  })),
  kind: Schema.Literals([
    "not_repository",
    "synchronized",
    "uncommitted",
    "ahead",
    "behind",
    "diverged",
    "detached",
    "no_upstream",
    "no_remote",
    "remote_unavailable",
  ]),
  checkedAt: Schema.Number,
  remoteCheckedAt: Schema.optionalKey(Schema.Number),
});
export type ThreadGitStatus = typeof ThreadGitStatus.Type;

type SameShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const threadGitStatusInStep: SameShape<ThreadGitStatus, BackendThreadGitStatus> = true;
void threadGitStatusInStep;

export const GitStatusResponse = Schema.Struct({ status: ThreadGitStatus });

export const GitActionResult = Schema.Struct({
  operationId: lenient(Schema.String),
  status: lenient(Schema.String),
  branch: lenient(Schema.String),
  commitSha: lenient(Schema.String),
  commitMessage: lenient(Schema.String),
  url: lenient(Schema.String),
  number: lenient(Schema.Number),
});
export type GitActionResult = typeof GitActionResult.Type;

export const GeneratedTitle = Schema.Struct({ title: lenient(Schema.String) });
