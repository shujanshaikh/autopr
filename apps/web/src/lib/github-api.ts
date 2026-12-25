import { Context, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { AUTOPR_REVIEW_MARKER } from "@autopr/backend/convex/lib/autopilot";

export interface GithubOAuthRepository {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  htmlUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  updatedAt?: string;
}

export type GithubRepositoryChoice = Pick<GithubOAuthRepository, "id" | "name" | "fullName" | "owner" | "private" | "defaultBranch">;

export interface GithubOAuthBranch {
  name: string;
  sha: string;
  protected: boolean;
}

export interface GithubPullRequestListItem {
  id: number;
  number: number;
  title: string;
  state: "open" | "closed";
  htmlUrl: string;
  user: string;
  userAvatarUrl?: string;
  updatedAt: string;
  draft: boolean;
  headRef: string;
  baseRef: string;
  mergedAt?: string;
}

export interface GithubOpenPullRequests {
  pulls: GithubPullRequestListItem[];
  totals: { open: number; merged: number; closed: number };
  latestNumber?: number;
}

export interface GithubOAuthPullRequest extends GithubPullRequestListItem {
  createdAt: string;
  headSha?: string;
}

export interface GithubPullRequestActor {
  login: string;
  avatarUrl?: string;
}

export interface GithubPullRequestDetail extends GithubOAuthPullRequest {
  headSha: string;
  headRepository?: string;
  body: string;
  author: GithubPullRequestActor;
  closedAt?: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  comments: number;
  reviewComments: number;
  mergeable: boolean | null;
  mergeableState: string;
  requestedReviewers: GithubPullRequestActor[];
  labels: Array<{ name: string; color: string }>;
}

const FileStatus = Schema.Literals(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]);

export interface GithubPullRequestFile {
  filename: string;
  previousFilename?: string;
  status: typeof FileStatus.Type;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  blobUrl: string;
}

export type GithubPullRequestTimelineItem =
  | {
      id: string;
      kind: "commit";
      createdAt: string;
      actor: GithubPullRequestActor;
      title: string;
      message: string;
      sha: string;
      url: string;
    }
  | {
      id: string;
      kind: "comment" | "review" | "review-comment";
      createdAt: string;
      actor: GithubPullRequestActor;
      association?: string;
      body: string;
      url: string;
      state?: string;
      path?: string;
      line?: number;
    };

export interface ResolvedGithubPullRequest {
  number: number;
  title: string;
  author: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  htmlUrl: string;
  head: {
    repositoryId: number;
    repositoryFullName: string;
    cloneUrl: string;
    branch: string;
    sha: string;
    branchAvailable: boolean;
    canPush: boolean;
  };
  base: {
    repositoryId: number;
    repositoryFullName: string;
    cloneUrl: string;
    branch: string;
    sha: string;
  };
  isFork: boolean;
}

export interface CreatedGithubPullRequest {
  id: number;
  number: number;
  title: string;
  htmlUrl: string;
  headRef: string;
  baseRef: string;
}

export interface GithubPullRequestCheckOutput {
  title?: string;
  summary?: string;
  text?: string;
  annotationsCount?: number;
}

export interface GithubCheckAnnotation {
  path: string;
  startLine: number;
  endLine: number;
  level: string;
  message: string;
  title?: string;
}

export interface GithubPullRequestCheck {
  id: string;
  checkRunId?: number;
  isGithubActions?: boolean;
  name: string;
  status: "success" | "failure" | "pending" | "neutral";
  description: string;
  url: string | null;
  output?: GithubPullRequestCheckOutput;
}

export interface GithubPullRequestChecks {
  checks: GithubPullRequestCheck[];
  truncated: boolean;
  headSha: string;
}

export type GithubPullRequestCheckView = Pick<GithubPullRequestCheck, "id" | "name" | "status" | "description" | "url">;

export type GithubPullRequestChecksView = Omit<GithubPullRequestChecks, "checks"> & { checks: GithubPullRequestCheckView[] };

export function pullRequestChecksView({ checks, truncated, headSha }: GithubPullRequestChecks): GithubPullRequestChecksView {
  return {
    checks: checks.map(({ id, name, status, description, url, output }) => ({
      id,
      name,
      status,
      description: output?.title ?? output?.summary ?? description,
      url,
    })),
    truncated,
    headSha,
  };
}

export interface GithubPullRequestReviewInput {
  commitId: string;
  body: string;
  comments: ReadonlyArray<{ path: string; line: number; body: string }>;
}

export type GithubMergeMethod = "merge" | "squash" | "rebase";

export interface GithubUserIdentity {
  username: string;
  name: string;
  email: string;
}

export class GithubApiError extends Schema.TaggedError<GithubApiError>()("GithubApiError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

export class GithubRequestError extends Schema.TaggedError<GithubRequestError>()("GithubRequestError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class GithubConnectionError extends Schema.TaggedError<GithubConnectionError>()("GithubConnectionError", {
  message: Schema.String,
}) {}

const Actor = Schema.NullOr(Schema.Struct({ login: Schema.String, avatar_url: Schema.optionalKey(Schema.String) }));
const RepoRef = Schema.Struct({ id: Schema.Number, full_name: Schema.String, clone_url: Schema.String });
const PullState = Schema.Literals(["open", "closed"]);

const RepositoryBody = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  full_name: Schema.String,
  private: Schema.Boolean,
  html_url: Schema.String,
  clone_url: Schema.String,
  default_branch: Schema.String,
  updated_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  owner: Schema.Struct({ login: Schema.String }),
});

const BranchBody = Schema.Struct({
  name: Schema.String,
  protected: Schema.Boolean,
  commit: Schema.Struct({ sha: Schema.String }),
});

const PullSummaryBody = Schema.Struct({
  id: Schema.Number,
  number: Schema.Number,
  title: Schema.String,
  state: PullState,
  html_url: Schema.String,
  user: Actor,
  created_at: Schema.String,
  updated_at: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
  merged_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  head: Schema.Struct({ ref: Schema.String, sha: Schema.optionalKey(Schema.String) }),
  base: Schema.Struct({ ref: Schema.String }),
});

const PullBody = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  state: PullState,
  merged_at: Schema.NullOr(Schema.String),
  draft: Schema.optionalKey(Schema.Boolean),
  html_url: Schema.String,
  user: Actor,
  head: Schema.Struct({ ref: Schema.String, sha: Schema.String, repo: Schema.NullOr(RepoRef) }),
  base: Schema.Struct({ ref: Schema.String, sha: Schema.String, repo: RepoRef }),
});

const PullDetailBody = Schema.Struct({
  ...PullSummaryBody.fields,
  body: Schema.NullOr(Schema.String),
  closed_at: Schema.NullOr(Schema.String),
  merged_at: Schema.NullOr(Schema.String),
  head: Schema.Struct({ ref: Schema.String, sha: Schema.String, repo: Schema.optionalKey(Schema.NullOr(RepoRef)) }),
  additions: Schema.Number,
  deletions: Schema.Number,
  changed_files: Schema.Number,
  commits: Schema.Number,
  comments: Schema.Number,
  review_comments: Schema.Number,
  mergeable: Schema.NullOr(Schema.Boolean),
  mergeable_state: Schema.String,
  requested_reviewers: Schema.optionalKey(Schema.Array(Schema.Struct({ login: Schema.String, avatar_url: Schema.optionalKey(Schema.String) }))),
  labels: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, color: Schema.String }))),
});

const PullHeadBody = Schema.Struct({ head: Schema.Struct({ sha: Schema.String }) });

const CreatedPullBody = Schema.Struct({
  id: Schema.Number,
  number: Schema.Number,
  title: Schema.String,
  html_url: Schema.String,
  head: Schema.Struct({ ref: Schema.String, sha: Schema.optionalKey(Schema.String) }),
  base: Schema.Struct({ ref: Schema.String }),
});

const CheckRunOutputBody = Schema.Struct({
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  annotations_count: Schema.optionalKey(Schema.Number),
});

const CheckRunsBody = Schema.Struct({
  check_runs: Schema.Array(Schema.Struct({
    id: Schema.Number,
    name: Schema.String,
    status: Schema.String,
    conclusion: Schema.NullOr(Schema.String),
    html_url: Schema.NullOr(Schema.String),
    app: Schema.optionalKey(Schema.NullOr(Schema.Struct({
      slug: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }))),
    output: Schema.optionalKey(Schema.NullOr(CheckRunOutputBody)),
  })),
});

const CheckRunAnnotationsBody = Schema.Array(Schema.Struct({
  path: Schema.String,
  start_line: Schema.Number,
  end_line: Schema.Number,
  annotation_level: Schema.NullOr(Schema.String),
  message: Schema.String,
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
}));

const StatusesBody = Schema.Array(Schema.Struct({
  id: Schema.Number,
  context: Schema.String,
  state: Schema.String,
  description: Schema.NullOr(Schema.String),
  target_url: Schema.NullOr(Schema.String),
}));

const FileBody = Schema.Struct({
  filename: Schema.String,
  previous_filename: Schema.optionalKey(Schema.String),
  status: FileStatus,
  additions: Schema.Number,
  deletions: Schema.Number,
  changes: Schema.Number,
  patch: Schema.optionalKey(Schema.String),
  blob_url: Schema.String,
});

const CommitBody = Schema.Struct({
  sha: Schema.String,
  html_url: Schema.String,
  author: Actor,
  commit: Schema.Struct({
    message: Schema.String,
    author: Schema.NullOr(Schema.Struct({ name: Schema.String, date: Schema.String })),
  }),
});

const IssueCommentBody = Schema.Struct({
  id: Schema.Number,
  html_url: Schema.String,
  body: Schema.String,
  created_at: Schema.String,
  user: Actor,
  author_association: Schema.optionalKey(Schema.String),
});

const ReviewBody = Schema.Struct({
  id: Schema.Number,
  html_url: Schema.String,
  body: Schema.NullOr(Schema.String),
  state: Schema.String,
  submitted_at: Schema.NullOr(Schema.String),
  user: Actor,
  author_association: Schema.optionalKey(Schema.String),
});

const ReviewCommentBody = Schema.Struct({
  ...IssueCommentBody.fields,
  path: Schema.String,
  line: Schema.NullOr(Schema.Number),
});

const PushPermissionBody = Schema.Struct({
  permissions: Schema.optionalKey(Schema.Struct({ push: Schema.optionalKey(Schema.Boolean) })),
});

const CollaboratorPermissionBody = Schema.Struct({
  permission: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    permissions: Schema.optionalKey(Schema.Struct({ push: Schema.optionalKey(Schema.Boolean) })),
  }))),
});

const UserBody = Schema.Struct({
  login: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const EmailsBody = Schema.Array(Schema.Struct({
  email: Schema.String,
  primary: Schema.optionalKey(Schema.Boolean),
  verified: Schema.optionalKey(Schema.Boolean),
}));

const ErrorBody = Schema.Struct({ message: Schema.String });

const ReviewThreadsBody = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({
        reviewThreads: Schema.Struct({
          nodes: Schema.Array(Schema.Struct({
            isResolved: Schema.Boolean,
            isOutdated: Schema.Boolean,
            comments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({
              body: Schema.String,
              author: Schema.NullOr(Schema.Struct({ __typename: Schema.String })),
            })) }),
          })),
          pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
        }),
      }),
    }),
  }),
});

const REVIEW_THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        nodes { isResolved isOutdated comments(first: 1) { nodes { body author { __typename } } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const PullRequestListNode = Schema.Struct({
  databaseId: Schema.NullOr(Schema.Number),
  number: Schema.Number,
  title: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  isDraft: Schema.Boolean,
  url: Schema.String,
  updatedAt: Schema.String,
  mergedAt: Schema.NullOr(Schema.String),
  headRefName: Schema.String,
  baseRefName: Schema.String,
  author: Schema.NullOr(Schema.Struct({ login: Schema.String, avatarUrl: Schema.String })),
});

const PullRequestListBody = Schema.Struct({
  data: Schema.NullOr(Schema.Struct({
    repository: Schema.NullOr(Schema.Struct({
      pullRequests: Schema.Struct({
        nodes: Schema.Array(PullRequestListNode),
        pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
      }),
    })),
  })),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))),
});

const PULL_REQUEST_LIST_NODES = `nodes {
        databaseId number title state isDraft url updatedAt mergedAt
        headRefName baseRefName author { login avatarUrl }
      }`;

const PULL_REQUEST_LIST_QUERY = `query($owner: String!, $repo: String!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(first: 100, after: $cursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      ${PULL_REQUEST_LIST_NODES}
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const PullRequestTotal = Schema.Struct({ totalCount: Schema.Number });

const OpenPullRequestsBody = Schema.Struct({
  data: Schema.NullOr(Schema.Struct({
    repository: Schema.NullOr(Schema.Struct({
      open: Schema.Struct({ totalCount: Schema.Number, nodes: Schema.Array(PullRequestListNode) }),
      merged: PullRequestTotal,
      closed: PullRequestTotal,
      latest: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ number: Schema.Number })) }),
    })),
  })),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))),
});

const OPEN_PULL_REQUESTS_QUERY = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    open: pullRequests(first: 100, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      ${PULL_REQUEST_LIST_NODES}
    }
    merged: pullRequests(states: MERGED) { totalCount }
    closed: pullRequests(states: CLOSED) { totalCount }
    latest: pullRequests(first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number } }
  }
}`;

function pullRequestListItem(pull: typeof PullRequestListNode.Type): GithubPullRequestListItem {
  return {
    id: pull.databaseId ?? pull.number,
    number: pull.number,
    title: pull.title,
    state: pull.state === "OPEN" ? "open" : "closed",
    htmlUrl: pull.url,
    user: pull.author?.login ?? "unknown",
    ...(pull.author?.avatarUrl ? { userAvatarUrl: pull.author.avatarUrl } : {}),
    updatedAt: pull.updatedAt,
    draft: pull.isDraft,
    headRef: pull.headRefName,
    baseRef: pull.baseRefName,
    ...(pull.mergedAt ? { mergedAt: pull.mergedAt } : {}),
  };
}

const RepositoryListBody = Schema.Struct({
  data: Schema.NullOr(Schema.Struct({
    viewer: Schema.NullOr(Schema.Struct({
      repositories: Schema.Struct({
        nodes: Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Struct({
          databaseId: Schema.NullOr(Schema.Number),
          name: Schema.String,
          isPrivate: Schema.Boolean,
          owner: Schema.Struct({ login: Schema.String }),
          defaultBranchRef: Schema.NullOr(Schema.Struct({ name: Schema.String })),
        })))),
        pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
      }),
    })),
  })),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))),
});

const GITHUB_API = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const MAX_ITEMS = 500;
const LISTING_PAGE_SIZE = 100;
const MAX_LISTING_PAGES = MAX_ITEMS / LISTING_PAGE_SIZE;
const MAX_PULL_REQUEST_DATA_PAGES = 5;

const REPOSITORY_LIST_QUERY = `query($cursor: String) {
  viewer {
    repositories(
      first: ${LISTING_PAGE_SIZE}
      after: $cursor
      affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
      ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      nodes {
        databaseId name isPrivate owner { login } defaultBranchRef { name }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

function parseLink(linkHeader: string | undefined, rel: "next" | "last"): string | undefined {
  for (const link of linkHeader?.split(",") ?? []) {
    const [urlPart, relPart] = link.split(";").map((part) => part.trim());
    if (relPart === `rel="${rel}"`) return urlPart?.replace(/^<|>$/g, "");
  }
  return undefined;
}

const tooManyItems = () => new GithubRequestError({
  message: `GitHub returned more than ${MAX_ITEMS} items. Narrow the selection and try again.`,
});

export function githubRequest(token: Redacted.Redacted<string> | string) {
  return (request: HttpClientRequest.HttpClientRequest) => request.pipe(
    HttpClientRequest.setHeaders({ Accept: "application/vnd.github+json", "X-GitHub-Api-Version": GITHUB_API_VERSION }),
    HttpClientRequest.bearerToken(token),
  );
}

const repoPath = (owner: string, repo: string) => `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

function httpUrl(value: string | null) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
}

function githubActor(actor: typeof Actor.Type): GithubPullRequestActor {
  return { login: actor?.login ?? "ghost", ...(actor?.avatar_url ? { avatarUrl: actor.avatar_url } : {}) };
}

function normalizeRepository(repo: typeof RepositoryBody.Type): GithubOAuthRepository {
  return {
    id: repo.id,
    name: repo.name,
    fullName: repo.full_name.toLowerCase(),
    owner: repo.owner.login,
    private: repo.private,
    htmlUrl: repo.html_url,
    cloneUrl: repo.clone_url,
    defaultBranch: repo.default_branch,
    updatedAt: repo.updated_at ?? undefined,
  };
}

function normalizePullSummary(pull: typeof PullSummaryBody.Type): GithubOAuthPullRequest {
  return {
    id: pull.id,
    number: pull.number,
    title: pull.title,
    state: pull.state,
    htmlUrl: pull.html_url,
    user: pull.user?.login ?? "unknown",
    ...(pull.user?.avatar_url ? { userAvatarUrl: pull.user.avatar_url } : {}),
    createdAt: pull.created_at,
    updatedAt: pull.updated_at,
    draft: Boolean(pull.draft),
    headRef: pull.head.ref,
    ...(pull.head.sha ? { headSha: pull.head.sha } : {}),
    baseRef: pull.base.ref,
  };
}

const MAX_CHECK_OUTPUT_FIELD_CHARS = 2_000;

function boundCheckField(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= MAX_CHECK_OUTPUT_FIELD_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_CHECK_OUTPUT_FIELD_CHARS - 1).trimEnd()}…`;
}

function normalizeCheckOutput(output: typeof CheckRunOutputBody.Type | null | undefined): GithubPullRequestCheckOutput | undefined {
  if (!output) return undefined;
  const title = boundCheckField(output.title);
  const summary = boundCheckField(output.summary);
  const text = boundCheckField(output.text);
  const annotationsCount = output.annotations_count && output.annotations_count > 0 ? output.annotations_count : undefined;
  if (!title && !summary && !text && annotationsCount === undefined) return undefined;
  return {
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(text ? { text } : {}),
    ...(annotationsCount !== undefined ? { annotationsCount } : {}),
  };
}

const MAX_CHECK_LOG_TAIL_BYTES = 64 * 1_024;

function appendTailBytes(current: Uint8Array<ArrayBuffer>, chunk: Uint8Array, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (chunk.byteLength >= maxBytes) {
    const next = new Uint8Array(maxBytes);
    next.set(chunk.subarray(chunk.byteLength - maxBytes), 0);
    return next;
  }
  const combinedLength = current.byteLength + chunk.byteLength;
  if (combinedLength <= maxBytes) {
    const next = new Uint8Array(combinedLength);
    next.set(current, 0);
    next.set(chunk, current.byteLength);
    return next;
  }
  const keepFromCurrent = maxBytes - chunk.byteLength;
  const next = new Uint8Array(maxBytes);
  next.set(current.subarray(current.byteLength - keepFromCurrent), 0);
  next.set(chunk, keepFromCurrent);
  return next;
}

type Token = Redacted.Redacted<string>;

export class GithubApi extends Context.Service<GithubApi, {
  repositories(token: Token): Effect.Effect<GithubRepositoryChoice[], GithubApiError | GithubRequestError>;
  repository(token: Token, owner: string, repo: string): Effect.Effect<GithubOAuthRepository, GithubApiError | GithubRequestError>;
  branch(token: Token, owner: string, repo: string, name: string): Effect.Effect<GithubOAuthBranch | undefined, GithubApiError | GithubRequestError>;
  branches(token: Token, owner: string, repo: string): Effect.Effect<GithubOAuthBranch[], GithubApiError | GithubRequestError>;
  branchNamesStartingWith(token: Token, owner: string, repo: string, prefix: string): Effect.Effect<string[], GithubApiError | GithubRequestError>;
  resolvePullRequest(token: Token, owner: string, repo: string, number: number): Effect.Effect<ResolvedGithubPullRequest, GithubApiError | GithubRequestError>;
  pullRequests(token: Token, owner: string, repo: string): Effect.Effect<GithubPullRequestListItem[], GithubApiError | GithubRequestError>;
  openPullRequests(token: Token, owner: string, repo: string): Effect.Effect<GithubOpenPullRequests, GithubApiError | GithubRequestError>;
  pullRequestDetail(token: Token, owner: string, repo: string, number: number): Effect.Effect<GithubPullRequestDetail, GithubApiError | GithubRequestError>;
  pullRequestChecks(token: Token, owner: string, repo: string, headSha: string): Effect.Effect<GithubPullRequestChecks, GithubApiError | GithubRequestError>;
  checkRunAnnotations(token: Token, owner: string, repo: string, checkRunId: number): Effect.Effect<GithubCheckAnnotation[], GithubApiError | GithubRequestError>;
  checkRunLogs(token: Token, owner: string, repo: string, checkRunId: number): Effect.Effect<string, GithubApiError | GithubRequestError>;
  pullRequestFiles(token: Token, owner: string, repo: string, number: number, headSha: string): Effect.Effect<GithubPullRequestFile[], GithubApiError | GithubRequestError>;
  pullRequestTimeline(token: Token, owner: string, repo: string, number: number): Effect.Effect<GithubPullRequestTimelineItem[], GithubApiError | GithubRequestError>;
  unresolvedReviewThreads(token: Token, owner: string, repo: string, number: number): Effect.Effect<number, GithubApiError | GithubRequestError>;
  commitPullRequests(token: Token, owner: string, repo: string, sha: string): Effect.Effect<number[], GithubApiError | GithubRequestError>;
  openPullRequestsIntoBranch(token: Token, owner: string, repo: string, branch: string): Effect.Effect<number[], GithubApiError | GithubRequestError>;
  createPullRequestReview(
    token: Token,
    owner: string,
    repo: string,
    number: number,
    review: GithubPullRequestReviewInput,
  ): Effect.Effect<void, GithubApiError | GithubRequestError>;
  pullRequestForBranch(
    token: Token,
    owner: string,
    repo: string,
    branch: string,
    options?: { base?: string; state?: "open" | "closed" | "all"; headOwner?: string },
  ): Effect.Effect<GithubOAuthPullRequest | undefined, GithubApiError | GithubRequestError>;
  createPullRequest(
    token: Token,
    owner: string,
    repo: string,
    options: { title: string; head: string; base: string; body?: string; draft?: boolean },
  ): Effect.Effect<CreatedGithubPullRequest, GithubApiError | GithubRequestError>;
  mergePullRequest(
    token: Token,
    owner: string,
    repo: string,
    number: number,
    options: { method: GithubMergeMethod; headSha: string },
  ): Effect.Effect<{ sha: string }, GithubApiError | GithubRequestError>;
  requireWriteAccess(token: Token, owner: string, repo: string, username: string): Effect.Effect<void, GithubConnectionError | GithubRequestError>;
  userIdentity(
    user: { firstName?: string | null; lastName?: string | null; email?: string | null },
    token: Token,
  ): Effect.Effect<GithubUserIdentity, GithubConnectionError | GithubRequestError>;
}>()("@autopr/web/lib/github-api/GithubApi") {
  static readonly layer = Layer.effect(GithubApi, Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;

    const send = (token: Token, request: HttpClientRequest.HttpClientRequest) =>
      client.execute(githubRequest(token)(request)).pipe(
        Effect.mapError((cause) => new GithubRequestError({ message: cause.message, cause })),
      );

    const decode = <S extends Schema.Decoder<unknown>>(schema: S) => (response: HttpClientResponse.HttpClientResponse) =>
      HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) => new GithubRequestError({ message: "GitHub returned an unexpected response.", cause })),
      );

    const json = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>>(
      token: Token,
      request: HttpClientRequest.HttpClientRequest,
      schema: S,
    ) {
      const response = yield* send(token, request);
      if (response.status < 200 || response.status >= 300) {
        const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(Effect.option);
        return yield* new GithubApiError({
          status: response.status,
          message: Option.match(body, { onNone: () => "GitHub request failed.", onSome: ({ message }) => message }),
        });
      }
      const data: S["Type"] = yield* decode(schema)(response);
      return {
        data,
        next: parseLink(response.headers.link, "next"),
        last: parseLink(response.headers.link, "last"),
      };
    });

    const get = <S extends Schema.Decoder<unknown>>(token: Token, url: string, schema: S) =>
      Effect.map(json(token, HttpClientRequest.get(url), schema), ({ data }) => data);

    const paginated = <S extends Schema.Decoder<unknown>>(token: Token, url: string, item: S, maxPages = Infinity) =>
      Stream.paginate({ url, page: 1 }, ({ url: pageUrl, page }) =>
        json(token, HttpClientRequest.get(pageUrl), Schema.Array(item)).pipe(
          Effect.map(({ data, next }) => [
            data,
            Option.filter(Option.map(Option.fromUndefinedOr(next), (nextUrl) => ({ url: nextUrl, page: page + 1 })), () => page < maxPages),
          ] as const),
        )).pipe(
        Stream.runFoldEffect((): Array<S["Type"]> => [], (items, entry) => {
          items.push(entry);
          return items.length > MAX_ITEMS
            ? Effect.fail(tooManyItems())
            : Effect.succeed(items);
        }),
      );

    const listing = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>>(token: Token, url: string, item: S) {
      const first = yield* json(token, HttpClientRequest.get(url), Schema.Array(item));
      if (!first.last) return first.data;
      const lastPage = Number(new URL(first.last).searchParams.get("page"));
      if (lastPage * LISTING_PAGE_SIZE > MAX_ITEMS) return yield* tooManyItems();
      const rest = yield* Effect.forEach(
        Array.from({ length: lastPage - 1 }, (_, index) => index + 2),
        (page) => get(token, `${url}&page=${page}`, Schema.Array(item)),
        { concurrency: "unbounded" },
      );
      return [first.data, ...rest].flat();
    });

    const repositories = Effect.fn("GithubApi.repositories")(function* (token: Token) {
      const repos: GithubRepositoryChoice[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_LISTING_PAGES; page++) {
        const response: { data: typeof RepositoryListBody.Type } = yield* json(
          token,
          HttpClientRequest.post(`${GITHUB_API}/graphql`).pipe(HttpClientRequest.bodyJsonUnsafe({
            query: REPOSITORY_LIST_QUERY,
            variables: { cursor },
          })),
          RepositoryListBody,
        );
        const viewer = response.data.data?.viewer;
        if (!viewer || response.data.errors?.length || !viewer.repositories.nodes) {
          return yield* new GithubApiError({
            status: response.data.data && !viewer ? 404 : 502,
            message: response.data.errors?.[0]?.message ?? "GitHub request failed.",
          });
        }
        for (const repo of viewer.repositories.nodes) {
          if (!repo || repo.databaseId === null) continue;
          repos.push({
            id: repo.databaseId,
            name: repo.name,
            fullName: `${repo.owner.login}/${repo.name}`.toLowerCase(),
            owner: repo.owner.login,
            private: repo.isPrivate,
            defaultBranch: repo.defaultBranchRef?.name ?? "",
          });
        }
        const { hasNextPage, endCursor } = viewer.repositories.pageInfo;
        if (!hasNextPage) return repos;
        if (!endCursor || endCursor === cursor) {
          return yield* new GithubRequestError({ message: "GitHub returned an incomplete repository list. Try again." });
        }
        cursor = endCursor;
      }
      return yield* tooManyItems();
    });

    const repository = Effect.fn("GithubApi.repository")(function* (token: Token, owner: string, repo: string) {
      return normalizeRepository(yield* get(token, repoPath(owner, repo), RepositoryBody));
    });

    const branch = Effect.fn("GithubApi.branch")(function* (
      token: Token,
      owner: string,
      repo: string,
      name: string,
    ) {
      const found = yield* get(
        token,
        `${repoPath(owner, repo)}/branches/${encodeURIComponent(name)}`,
        BranchBody,
      ).pipe(
        Effect.catchIf(
          (error) => error._tag === "GithubApiError" && error.status === 404,
          () => Effect.succeed(undefined),
        ),
      );
      return found ? { name: found.name, sha: found.commit.sha, protected: found.protected } : undefined;
    });

    const branches = Effect.fn("GithubApi.branches")(function* (token: Token, owner: string, repo: string) {
      const list = yield* listing(token, `${repoPath(owner, repo)}/branches?per_page=${LISTING_PAGE_SIZE}`, BranchBody);
      return list.map((branch) => ({ name: branch.name, sha: branch.commit.sha, protected: branch.protected }));
    });

    const branchNamesStartingWith = Effect.fn("GithubApi.branchNamesStartingWith")(function* (token: Token, owner: string, repo: string, prefix: string) {
      const refs = yield* paginated(token, `${repoPath(owner, repo)}/git/matching-refs/heads/${prefix}?per_page=100`, Schema.Struct({ ref: Schema.String }));
      return refs.map(({ ref }) => ref.slice("refs/heads/".length));
    });

    const resolvePullRequest = Effect.fn("GithubApi.resolvePullRequest")(function* (
      token: Token,
      owner: string,
      repo: string,
      number: number,
    ) {
      const pull = yield* get(token, `${repoPath(owner, repo)}/pulls/${number}`, PullBody);
      const headRepo = pull.head.repo;
      if (!headRepo) {
        return yield* new GithubApiError({ status: 410, message: "The pull request's source repository is no longer available." });
      }

      const access = yield* Effect.gen(function* () {
        const permissions = yield* get(token, `${GITHUB_API}/repos/${headRepo.full_name}`, PushPermissionBody);
        yield* get(token, `${GITHUB_API}/repos/${headRepo.full_name}/branches/${encodeURIComponent(pull.head.ref)}`, Schema.Unknown);
        return { canPush: Boolean(permissions.permissions?.push), branchAvailable: true };
      }).pipe(Effect.catchIf(
        (error) => error._tag === "GithubApiError" && error.status === 404,
        () => Effect.succeed({ canPush: false, branchAvailable: false }),
      ));

      return {
        number: pull.number,
        title: pull.title,
        author: pull.user?.login ?? "unknown",
        state: pull.merged_at ? "merged" : pull.state,
        draft: Boolean(pull.draft),
        htmlUrl: pull.html_url,
        head: {
          repositoryId: headRepo.id,
          repositoryFullName: headRepo.full_name.toLowerCase(),
          cloneUrl: headRepo.clone_url,
          branch: pull.head.ref,
          sha: pull.head.sha,
          branchAvailable: access.branchAvailable,
          canPush: access.canPush,
        },
        base: {
          repositoryId: pull.base.repo.id,
          repositoryFullName: pull.base.repo.full_name.toLowerCase(),
          cloneUrl: pull.base.repo.clone_url,
          branch: pull.base.ref,
          sha: pull.base.sha,
        },
        isFork: headRepo.id !== pull.base.repo.id,
      } satisfies ResolvedGithubPullRequest;
    });

    const pullRequests = Effect.fn("GithubApi.pullRequests")(function* (token: Token, owner: string, repo: string) {
      const pulls: GithubPullRequestListItem[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PULL_REQUEST_DATA_PAGES; page++) {
        const response: { data: typeof PullRequestListBody.Type } = yield* json(
          token,
          HttpClientRequest.post(`${GITHUB_API}/graphql`).pipe(HttpClientRequest.bodyJsonUnsafe({
            query: PULL_REQUEST_LIST_QUERY,
            variables: { owner, repo, cursor },
          })),
          PullRequestListBody,
        );
        const repository = response.data.data?.repository;
        if (!repository) {
          return yield* new GithubApiError({
            status: response.data.data ? 404 : 502,
            message: response.data.errors?.[0]?.message ?? "GitHub request failed.",
          });
        }
        pulls.push(...repository.pullRequests.nodes.map(pullRequestListItem));
        const { hasNextPage, endCursor } = repository.pullRequests.pageInfo;
        if (!hasNextPage || !endCursor) break;
        cursor = endCursor;
      }
      return pulls;
    });

    const openPullRequests = Effect.fn("GithubApi.openPullRequests")(function* (token: Token, owner: string, repo: string) {
      const { data: body } = yield* json(
        token,
        HttpClientRequest.post(`${GITHUB_API}/graphql`).pipe(HttpClientRequest.bodyJsonUnsafe({
          query: OPEN_PULL_REQUESTS_QUERY,
          variables: { owner, repo },
        })),
        OpenPullRequestsBody,
      );
      const repository = body.data?.repository;
      if (!repository) {
        return yield* new GithubApiError({
          status: body.data ? 404 : 502,
          message: body.errors?.[0]?.message ?? "GitHub request failed.",
        });
      }
      const { open, merged, closed, latest } = repository;
      return {
        pulls: open.nodes.map(pullRequestListItem),
        totals: { open: open.totalCount, merged: merged.totalCount, closed: closed.totalCount },
        ...(latest.nodes[0] ? { latestNumber: latest.nodes[0].number } : {}),
      };
    });

    const pullRequestDetail = Effect.fn("GithubApi.pullRequestDetail")(function* (
      token: Token,
      owner: string,
      repo: string,
      number: number,
    ) {
      const pull = yield* get(token, `${repoPath(owner, repo)}/pulls/${number}`, PullDetailBody);
      return {
        id: pull.id,
        number: pull.number,
        title: pull.title,
        body: pull.body ?? "",
        state: pull.state,
        htmlUrl: pull.html_url,
        user: pull.user?.login ?? "ghost",
        author: githubActor(pull.user),
        createdAt: pull.created_at,
        updatedAt: pull.updated_at,
        ...(pull.closed_at ? { closedAt: pull.closed_at } : {}),
        ...(pull.merged_at ? { mergedAt: pull.merged_at } : {}),
        draft: Boolean(pull.draft),
        headRef: pull.head.ref,
        headSha: pull.head.sha,
        headRepository: pull.head.repo?.full_name,
        baseRef: pull.base.ref,
        additions: pull.additions,
        deletions: pull.deletions,
        changedFiles: pull.changed_files,
        commits: pull.commits,
        comments: pull.comments,
        reviewComments: pull.review_comments,
        mergeable: pull.mergeable,
        mergeableState: pull.mergeable_state,
        requestedReviewers: (pull.requested_reviewers ?? []).map(githubActor),
        labels: (pull.labels ?? []).map((label) => ({ name: label.name, color: label.color })),
      } satisfies GithubPullRequestDetail;
    });

    const checkPages = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>, Item extends { id: number }>(
      token: Token,
      url: string,
      schema: S,
      entries: (page: S["Type"]) => readonly Item[],
    ) {
      let page = yield* json(token, HttpClientRequest.get(url), schema);
      const pages = [page.data];
      while (page.next?.startsWith(`${GITHUB_API}/`) && pages.length < MAX_PULL_REQUEST_DATA_PAGES) {
        page = yield* json(token, HttpClientRequest.get(page.next), schema);
        pages.push(page.data);
      }
      const items = pages.flatMap(entries);
      const byId = new Map(items.map((item) => [item.id, item]));
      const pagesOverlap = byId.size < items.length;
      return { items: [...byId.values()], truncated: Boolean(page.next) || pagesOverlap };
    });

    const pullRequestChecks = Effect.fn("GithubApi.pullRequestChecks")(function* (
      token: Token,
      owner: string,
      repo: string,
      headSha: string,
    ) {
      const baseUrl = `${repoPath(owner, repo)}/commits/${encodeURIComponent(headSha)}`;
      const [runs, statuses] = yield* Effect.all([
        checkPages(token, `${baseUrl}/check-runs?per_page=100&filter=latest`, CheckRunsBody, (page) => page.check_runs),
        checkPages(token, `${baseUrl}/statuses?per_page=100`, StatusesBody, (page) => page),
      ], { concurrency: "unbounded" });
      const checks: GithubPullRequestCheck[] = runs.items.map((run) => {
        const output = normalizeCheckOutput(run.output);
        const url = httpUrl(run.html_url);
        const isGithubActions = run.app?.slug === "github-actions" || Boolean(url?.includes("/actions/runs/"));
        return {
          id: `check:${run.id}`,
          checkRunId: run.id,
          ...(isGithubActions ? { isGithubActions: true } : {}),
          name: run.name,
          status: run.status !== "completed" ? "pending"
            : run.conclusion === "success" ? "success"
            : run.conclusion === "neutral" || run.conclusion === "skipped" ? "neutral"
            : "failure",
          description: (run.conclusion ?? run.status).replaceAll("_", " "),
          url,
          ...(output ? { output } : {}),
        };
      });
      const contexts = new Set<string>();
      for (const status of statuses.items) {
        const context = status.context.toLowerCase();
        if (contexts.has(context)) continue;
        contexts.add(context);
        checks.push({
          id: `status:${status.id}`,
          name: status.context,
          status: status.state === "success" ? "success" : status.state === "pending" ? "pending" : "failure",
          description: status.description ?? status.state,
          url: httpUrl(status.target_url),
        });
      }
      return { checks, truncated: runs.truncated || statuses.truncated, headSha } satisfies GithubPullRequestChecks;
    });

    const checkRunAnnotations = Effect.fn("GithubApi.checkRunAnnotations")(function* (
      token: Token,
      owner: string,
      repo: string,
      checkRunId: number,
    ) {
      const annotations = yield* get(
        token,
        `${repoPath(owner, repo)}/check-runs/${checkRunId}/annotations?per_page=50`,
        CheckRunAnnotationsBody,
      );
      return annotations.map((annotation): GithubCheckAnnotation => ({
        path: annotation.path,
        startLine: annotation.start_line,
        endLine: annotation.end_line,
        level: annotation.annotation_level ?? "notice",
        message: annotation.message,
        ...(annotation.title ? { title: annotation.title } : {}),
      }));
    });

    const checkRunLogs = Effect.fn("GithubApi.checkRunLogs")(function* (
      token: Token,
      owner: string,
      repo: string,
      checkRunId: number,
    ) {
      const response = yield* send(token, HttpClientRequest.get(`${repoPath(owner, repo)}/actions/jobs/${checkRunId}/logs`));
      if (response.status < 200 || response.status >= 300) {
        const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(Effect.option);
        return yield* new GithubApiError({
          status: response.status,
          message: Option.match(body, { onNone: () => "GitHub request failed.", onSome: ({ message }) => message }),
        });
      }
      const tail = yield* Stream.runFold(
        response.stream,
        () => new Uint8Array(0),
        (buffer, chunk) => appendTailBytes(buffer, chunk, MAX_CHECK_LOG_TAIL_BYTES),
      ).pipe(
        Effect.mapError((cause) => new GithubRequestError({ message: "Could not read GitHub Actions job logs.", cause })),
      );
      return new TextDecoder("utf-8", { fatal: false }).decode(tail);
    });

    const pullRequestFiles = Effect.fn("GithubApi.pullRequestFiles")(function* (
      token: Token,
      owner: string,
      repo: string,
      number: number,
      headSha: string,
    ) {
      const validateHead = Effect.gen(function* () {
        const pull = yield* get(token, `${repoPath(owner, repo)}/pulls/${number}`, PullHeadBody);
        if (pull.head.sha !== headSha) {
          return yield* new GithubApiError({
            status: 409,
            message: "The pull request changed. Refresh pull requests to review the latest commit.",
          });
        }
      });
      const [, files] = yield* Effect.all([
        validateHead,
        paginated(
          token,
          `${repoPath(owner, repo)}/pulls/${number}/files?per_page=100`,
          FileBody,
          MAX_PULL_REQUEST_DATA_PAGES,
        ),
      ], { concurrency: "unbounded" });
      yield* validateHead;
      return files.map((file): GithubPullRequestFile => ({
        filename: file.filename,
        ...(file.previous_filename ? { previousFilename: file.previous_filename } : {}),
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        ...(file.patch ? { patch: file.patch } : {}),
        blobUrl: file.blob_url,
      }));
    });

    const pullRequestTimeline = Effect.fn("GithubApi.pullRequestTimeline")(function* (
      token: Token,
      owner: string,
      repo: string,
      number: number,
    ) {
      const baseUrl = repoPath(owner, repo);
      const page = <S extends Schema.Decoder<unknown>>(path: string, item: S) =>
        paginated(token, `${baseUrl}${path}?per_page=100`, item, MAX_PULL_REQUEST_DATA_PAGES);
      const [commits, comments, reviews, reviewComments] = yield* Effect.all([
        page(`/pulls/${number}/commits`, CommitBody),
        page(`/issues/${number}/comments`, IssueCommentBody),
        page(`/pulls/${number}/reviews`, ReviewBody),
        page(`/pulls/${number}/comments`, ReviewCommentBody),
      ], { concurrency: "unbounded" });

      const items: GithubPullRequestTimelineItem[] = [
        ...commits.map((commit): GithubPullRequestTimelineItem => {
          const [title = "Commit", ...bodyLines] = commit.commit.message.split("\n");
          return {
            id: `commit:${commit.sha}`,
            kind: "commit",
            createdAt: commit.commit.author?.date ?? "",
            actor: commit.author ? githubActor(commit.author) : { login: commit.commit.author?.name ?? "ghost" },
            title,
            message: bodyLines.join("\n").trim(),
            sha: commit.sha,
            url: commit.html_url,
          };
        }),
        ...comments.map((comment): GithubPullRequestTimelineItem => ({
          id: `comment:${comment.id}`,
          kind: "comment",
          createdAt: comment.created_at,
          actor: githubActor(comment.user),
          association: comment.author_association,
          body: comment.body,
          url: comment.html_url,
        })),
        ...reviewComments.map((comment): GithubPullRequestTimelineItem => ({
          id: `review-comment:${comment.id}`,
          kind: "review-comment",
          createdAt: comment.created_at,
          actor: githubActor(comment.user),
          association: comment.author_association,
          body: comment.body,
          url: comment.html_url,
          path: comment.path,
          ...(comment.line !== null ? { line: comment.line } : {}),
        })),
        ...reviews.flatMap((review): GithubPullRequestTimelineItem[] => review.submitted_at === null ? [] : [{
          id: `review:${review.id}`,
          kind: "review",
          createdAt: review.submitted_at,
          actor: githubActor(review.user),
          association: review.author_association,
          body: review.body ?? "",
          url: review.html_url,
          state: review.state.toLowerCase(),
        }]),
      ];
      return items.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    });

    const unresolvedReviewThreads = Effect.fn("GithubApi.unresolvedReviewThreads")(function* (
      token: Token,
      owner: string,
      repo: string,
      number: number,
    ) {
      const pageAt = (cursor: string | null) => json(
        token,
        HttpClientRequest.post(`${GITHUB_API}/graphql`).pipe(HttpClientRequest.bodyJsonUnsafe({
          query: REVIEW_THREADS_QUERY,
          variables: { owner, repo, number, cursor },
        })),
        ReviewThreadsBody,
      );
      let cursor: string | null = null;
      let unresolved = 0;
      for (let page = 0; page < MAX_PULL_REQUEST_DATA_PAGES; page++) {
        const response: { data: typeof ReviewThreadsBody.Type } = yield* pageAt(cursor);
        const { nodes, pageInfo } = response.data.data.repository.pullRequest.reviewThreads;
        unresolved += nodes
          .filter((thread) => !thread.isResolved && !thread.isOutdated)
          .filter((thread) => {
            const first = thread.comments.nodes[0];
            return first?.author?.__typename !== "Bot" || !first.body.startsWith(AUTOPR_REVIEW_MARKER);
          }).length;
        if (!pageInfo.hasNextPage) return unresolved;
        if (!pageInfo.endCursor || cursor === pageInfo.endCursor) break;
        cursor = pageInfo.endCursor;
      }
      return Math.max(unresolved, 1);
    });

    const commitPullRequests = Effect.fn("GithubApi.commitPullRequests")(function* (
      token: Token,
      owner: string,
      repo: string,
      sha: string,
    ) {
      const pulls = yield* get(
        token,
        `${repoPath(owner, repo)}/commits/${encodeURIComponent(sha)}/pulls?per_page=100`,
        Schema.Array(PullSummaryBody),
      );
      return pulls.filter((pull) => pull.state === "open").map((pull) => pull.number);
    });

    const openPullRequestsIntoBranch = Effect.fn("GithubApi.openPullRequestsIntoBranch")(function* (
      token: Token,
      owner: string,
      repo: string,
      branch: string,
    ) {
      const pulls = yield* paginated(
        token,
        `${repoPath(owner, repo)}/pulls?state=open&base=${encodeURIComponent(branch)}&per_page=100`,
        Schema.Struct({ number: Schema.Number }),
        MAX_PULL_REQUEST_DATA_PAGES,
      );
      return pulls.map((pull) => pull.number);
    });

    const createPullRequestReview = Effect.fn("GithubApi.createPullRequestReview")(function* (
      token: Token,
      owner: string,
      repo: string,
      number: number,
      review: GithubPullRequestReviewInput,
    ) {
      yield* json(
        token,
        HttpClientRequest.post(`${repoPath(owner, repo)}/pulls/${number}/reviews`).pipe(HttpClientRequest.bodyJsonUnsafe({
          commit_id: review.commitId,
          event: "COMMENT",
          body: review.body,
          comments: review.comments.map((comment) => ({ path: comment.path, line: comment.line, side: "RIGHT", body: comment.body })),
        })),
        Schema.Unknown,
      );
    });

    const pullRequestForBranch = Effect.fn("GithubApi.pullRequestForBranch")(function* (
      token: Token,
      owner: string,
      repo: string,
      branch: string,
      options: { base?: string; state?: "open" | "closed" | "all"; headOwner?: string } = {},
    ) {
      const state = options.state ?? "all";
      const base = options.base ? `&base=${encodeURIComponent(options.base)}` : "";
      const head = encodeURIComponent(`${options.headOwner ?? owner}:${branch}`);
      const pulls = yield* get(
        token,
        `${repoPath(owner, repo)}/pulls?state=${state}&head=${head}${base}&per_page=1`,
        Schema.Array(PullSummaryBody),
      );
      const pull = pulls[0];
      return pull ? normalizePullSummary(pull) : undefined;
    });

    const createPullRequest = Effect.fn("GithubApi.createPullRequest")(function* (
      token: Token,
      owner: string,
      repo: string,
      options: { title: string; head: string; base: string; body?: string; draft?: boolean },
    ) {
      const { data } = yield* json(
        token,
        HttpClientRequest.post(`${repoPath(owner, repo)}/pulls`).pipe(HttpClientRequest.bodyJsonUnsafe({
          title: options.title,
          head: options.head,
          base: options.base,
          body: options.body,
          draft: options.draft ?? false,
        })),
        CreatedPullBody,
      );
      return {
        id: data.id,
        number: data.number,
        title: data.title,
        htmlUrl: data.html_url,
        headRef: data.head.ref,
        baseRef: data.base.ref,
      } satisfies CreatedGithubPullRequest;
    });

    const mergePullRequest = Effect.fn("GithubApi.mergePullRequest")(function* (
      token: Token,
      owner: string,
      repo: string,
      number: number,
      options: { method: GithubMergeMethod; headSha: string },
    ) {
      const { data } = yield* json(
        token,
        HttpClientRequest.put(`${repoPath(owner, repo)}/pulls/${number}/merge`).pipe(HttpClientRequest.bodyJsonUnsafe({
          merge_method: options.method,
          sha: options.headSha,
        })),
        Schema.Struct({ sha: Schema.String }),
      );
      return { sha: data.sha };
    });

    const requireWriteAccess = Effect.fn("GithubApi.requireWriteAccess")(function* (
      token: Token,
      owner: string,
      repo: string,
      username: string,
    ) {
      const body = yield* get(
        token,
        `${repoPath(owner, repo)}/collaborators/${encodeURIComponent(username)}/permission`,
        CollaboratorPermissionBody,
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.catchTag("GithubApiError", (error) => Effect.fail(new GithubConnectionError({
        message: error.status === 404
          ? `Your GitHub account cannot push to ${owner}/${repo}.`
          : `Could not verify your GitHub write access to ${owner}/${repo}.`,
      }))),
      );
      const canPush = body.user?.permissions?.push === true
        || body.permission === "admin" || body.permission === "maintain" || body.permission === "write";
      if (!canPush) return yield* new GithubConnectionError({ message: `Your GitHub account cannot push to ${owner}/${repo}.` });
    });

    const userIdentity = Effect.fn("GithubApi.userIdentity")(function* (
      user: { firstName?: string | null; lastName?: string | null; email?: string | null },
      token: Token,
    ) {
      const githubUser = yield* get(token, `${GITHUB_API}/user`, UserBody).pipe(
        Effect.catchTag("GithubApiError", () =>
          Effect.fail(new GithubConnectionError({ message: "Could not load the connected GitHub user." }))),
      );
      const emails = yield* get(token, `${GITHUB_API}/user/emails`, EmailsBody).pipe(Effect.option);
      const listed = Option.match(emails, {
        onNone: () => undefined,
        onSome: (list) =>
          list.find((item) => item.primary && item.verified)?.email
          ?? list.find((item) => item.verified)?.email
          ?? list.find((item) => item.primary)?.email
          ?? list[0]?.email,
      });
      const email = listed ?? githubUser.email ?? user.email ?? undefined;
      if (!email) {
        return yield* new GithubConnectionError({ message: "Could not determine the connected GitHub user's email." });
      }
      const username = githubUser.login ?? "x-access-token";
      const workosName = [user.firstName, user.lastName].filter(Boolean).join(" ");
      return { username, name: githubUser.name ?? githubUser.login ?? (workosName || username), email };
    });

    return GithubApi.of({
      repositories,
      repository,
      branch,
      branches,
      branchNamesStartingWith,
      resolvePullRequest,
      pullRequests,
      openPullRequests,
      pullRequestDetail,
      pullRequestChecks,
      checkRunAnnotations,
      checkRunLogs,
      pullRequestFiles,
      pullRequestTimeline,
      unresolvedReviewThreads,
      commitPullRequests,
      openPullRequestsIntoBranch,
      createPullRequestReview,
      pullRequestForBranch,
      createPullRequest,
      mergePullRequest,
      requireWriteAccess,
      userIdentity,
    });
  }));
}
