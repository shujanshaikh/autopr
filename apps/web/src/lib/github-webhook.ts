import { Option, Schema } from "effect";

export interface GithubWebhookTarget {
  readonly repository: string;
  readonly number: number;
}

export interface MergedPullRequest extends GithubWebhookTarget {
  readonly headSha: string;
  readonly mergedAt: number;
}

const SIGNATURE_PREFIX = "sha256=";
const BRANCH_REF = "refs/heads/";
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const PULL_REQUEST_ACTIONS = new Set(["opened", "reopened", "synchronize", "closed", "ready_for_review", "edited"]);

function hexBytes(hex: string) {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return undefined;
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

export async function verifyGithubWebhookSignature(secret: string, body: string, header: string | null) {
  if (!header?.startsWith(SIGNATURE_PREFIX)) return false;
  const signature = hexBytes(header.slice(SIGNATURE_PREFIX.length));
  if (!signature) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return await crypto.subtle.verify("HMAC", key, signature, encoder.encode(body));
}

const Numbered = Schema.Struct({ number: Schema.Number });

const PullRequest = Schema.Struct({
  number: Schema.Number,
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  head: Schema.optional(Schema.Struct({ sha: Schema.String })),
});

const Payload = Schema.Struct({
  action: Schema.optional(Schema.String),
  sha: Schema.optional(Schema.String),
  ref: Schema.optional(Schema.String),
  deleted: Schema.optional(Schema.Boolean),
  state: Schema.optional(Schema.String),
  repository: Schema.Struct({ full_name: Schema.String }),
  pull_request: Schema.optional(PullRequest),
  issue: Schema.optional(Schema.Struct({ number: Schema.Number, pull_request: Schema.optional(Schema.Unknown) })),
  check_suite: Schema.optional(Schema.Struct({ pull_requests: Schema.Array(Numbered) })),
  check_run: Schema.optional(Schema.Struct({
    conclusion: Schema.NullOr(Schema.String),
    pull_requests: Schema.Array(Numbered),
  })),
});

function pullRequestNumbers(event: string, payload: typeof Payload.Type): readonly number[] {
  const { action } = payload;
  switch (event) {
    case "check_suite":
      return action === "completed" ? payload.check_suite?.pull_requests.map(({ number }) => number) ?? [] : [];
    case "check_run":
      return action === "completed" && FAILED_CONCLUSIONS.has(payload.check_run?.conclusion ?? "")
        ? payload.check_run?.pull_requests.map(({ number }) => number) ?? []
        : [];
    case "pull_request":
      return action && PULL_REQUEST_ACTIONS.has(action) && payload.pull_request ? [payload.pull_request.number] : [];
    case "pull_request_review":
      return action === "submitted" && payload.pull_request ? [payload.pull_request.number] : [];
    case "pull_request_review_comment":
      return action === "created" && payload.pull_request ? [payload.pull_request.number] : [];
    case "pull_request_review_thread":
      return payload.pull_request ? [payload.pull_request.number] : [];
    case "issue_comment":
      return action === "created" && payload.issue?.pull_request ? [payload.issue.number] : [];
    default:
      return [];
  }
}

function mergedPullRequest(event: string, repository: string, payload: typeof Payload.Type): MergedPullRequest | undefined {
  const { action, pull_request: pullRequest } = payload;
  if (event !== "pull_request" || action !== "closed" || !pullRequest?.merged_at || !pullRequest.head) return undefined;
  return { repository, number: pullRequest.number, headSha: pullRequest.head.sha, mergedAt: Date.parse(pullRequest.merged_at) };
}

export function githubWebhookTargets(event: string, body: string) {
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Payload))(body);
  if (Option.isNone(decoded)) return { pullRequests: [], commits: [], baseBranches: [], merged: undefined };
  const payload = decoded.value;
  const repository = payload.repository.full_name.toLowerCase();
  const pullRequests: GithubWebhookTarget[] = [...new Set(pullRequestNumbers(event, payload))].map((number) => ({ repository, number }));
  const commits = event === "status" && payload.sha && payload.state !== "pending" ? [{ repository, sha: payload.sha }] : [];
  const branch = event === "push" && !payload.deleted && payload.ref?.startsWith(BRANCH_REF) ? payload.ref.slice(BRANCH_REF.length) : undefined;
  const baseBranches = branch ? [{ repository, branch }] : [];
  return { pullRequests, commits, baseBranches, merged: mergedPullRequest(event, repository, payload) };
}
