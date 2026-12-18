import "@tanstack/react-start/server-only";

import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { ProjectRecord } from "@autopr/backend/convex/lib/projectListRow";
import { parsePullRequestKey, pullRequestKey } from "@autopr/backend/convex/lib/autopilot";
import { Effect } from "effect";

import { resolveThreadWorkspace } from "#/lib/api-route-server";
import { GithubApi, GithubConnectionError } from "#/lib/github-api";
import { GithubAccount } from "#/lib/github-oauth-server";
import { WorkOSSession } from "#/lib/workos-session";

export const authorizeAutopilotPullRequest = Effect.fn("autopilot.authorizePullRequest")(function* (
  project: ProjectRecord,
  thread: Doc<"threads">,
  key: string,
) {
  const baseRepository = thread.pullRequest?.imported?.baseRepository ?? project.repoFullName;
  const { repository, number } = parsePullRequestKey(key);
  const [owner, repo, ...rest] = repository.split("/");
  const invalidBinding = () => new GithubConnectionError({ message: "The pull request does not match this thread's branch." });
  if (!owner || !repo || rest.length > 0 || !Number.isSafeInteger(number) || number < 1
    || number !== thread.pullRequest?.number || key !== pullRequestKey(baseRepository, number)) {
    return yield* invalidBinding();
  }

  const github = yield* GithubApi;
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const token = yield* GithubAccount.use((account) => account.oauthToken(auth.user.id));
  const { username } = yield* github.userIdentity(auth.user, token);
  yield* github.requireWriteAccess(token, owner, repo, username);

  const detail = yield* github.pullRequestDetail(token, owner, repo, number);
  const expectedRepository = thread.pullRequest.imported?.headRepository ?? project.repoFullName;
  const expectedRef = thread.pullRequest.imported?.headBranch ?? thread.featureBranch
    ?? (yield* resolveThreadWorkspace(thread)).featureBranch;
  if (detail.headRef !== expectedRef || detail.headRepository?.toLowerCase() !== expectedRepository.toLowerCase()) {
    return yield* invalidBinding();
  }
  return { detail, token, owner, repo };
});
