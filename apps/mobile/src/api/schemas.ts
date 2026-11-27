import type { ThreadGitStatus as BackendThreadGitStatus } from "@autopr/backend/convex/lib/gitStatus";
import { Effect, Schema } from "effect";

/** An optional display field: a value that does not decode reads as absent. */
const lenient = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(schema).pipe(Schema.catchDecoding(() => Effect.succeedNone));

/** `/api/codex/status` and `/api/grok/status`. */
export const ProviderStatus = Schema.Struct({
  connected: Schema.Boolean,
  email: lenient(Schema.String),
  plan: lenient(Schema.String),
  models: lenient(Schema.Array(Schema.String)),
});
export type ProviderStatus = typeof ProviderStatus.Type;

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

/** `POST /api/projects/from-github`. */
export const CreatedProject = Schema.Struct({
  projectId: Schema.String,
  sandboxStatus: Schema.String,
  error: lenient(Schema.String),
});

/** `POST /api/project/:id/branch`. */
export const SwitchedBranch = Schema.Struct({ branch: Schema.String, status: Schema.Literal("ready") });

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

/** The backend's `threadGitStatusValidator` as a Schema; the assertion below keeps the two in step. */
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

// Fails to compile when the backend validator and this Schema drift apart.
type SameShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const threadGitStatusInStep: SameShape<ThreadGitStatus, BackendThreadGitStatus> = true;
void threadGitStatusInStep;

export const GitStatusResponse = Schema.Struct({ status: ThreadGitStatus });

/** `POST /api/project/:id/thread/:threadId` with a Git action. */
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

/** `GET /api/project/:id/thread/:threadId?recordingId=...&prepare=1`. */
export const PreparedRecording = Schema.Struct({ url: lenient(Schema.String), error: lenient(Schema.String) });

/** `POST /api/project/:id/thread/:threadId` with `generate_title`. */
export const GeneratedTitle = Schema.Struct({ title: lenient(Schema.String) });
