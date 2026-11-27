import "@tanstack/react-start/server-only";

import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { Duration, Effect, Option, type Redacted } from "effect";

import {
  GithubApi,
  type GithubCheckAnnotation,
  type GithubPullRequestCheck,
} from "#/lib/github-api";
import { currentUserGithubToken, safeErrorMessage } from "#/lib/github-oauth-server";
import {
  cleanCiLogTail,
  summarizePullRequestChecks,
  truncateCiText,
  type ThreadPullRequestCheckFailure,
  type ThreadPullRequestCiContext,
} from "#/lib/pull-request-ci";

const CI_BASE_TIMEOUT = Duration.seconds(3);
const CI_ENRICH_CHECK_TIMEOUT = Duration.millis(2_500);
const MAX_FAILURE_DETAILS = 5;
const MAX_ANNOTATIONS_PER_CHECK = 10;
const GENERIC_EXIT_CODE_RE = /^process completed with exit code \d+\.?$/i;

export function resolveThreadPullRequestNumber(
  thread: Pick<Doc<"threads">, "pullRequestNumber" | "gitStatus">,
): number | undefined {
  return thread.pullRequestNumber ?? thread.gitStatus?.pullRequest?.number;
}

function formatAnnotation(annotation: GithubCheckAnnotation): string {
  const location = annotation.startLine > 0
    ? annotation.endLine > annotation.startLine
      ? `${annotation.path}:${annotation.startLine}-${annotation.endLine}`
      : `${annotation.path}:${annotation.startLine}`
    : annotation.path;
  const heading = annotation.title?.trim();
  const detail = truncateCiText(annotation.message, 400) ?? annotation.message;
  return `${location} [${annotation.level}]: ${heading && !detail.includes(heading) ? `${heading} — ` : ""}${detail}`;
}

function summarizeCheckOutput(check: GithubPullRequestCheck): string | undefined {
  if (!check.output) return undefined;
  const parts = [check.output.title, check.output.summary, check.output.text]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part));
  const unique: string[] = [];
  for (const part of parts) {
    if (!unique.some((existing) => existing.includes(part))) unique.push(part);
  }
  return truncateCiText(unique.join("\n"));
}

function hasActionableAnnotation(annotations: readonly GithubCheckAnnotation[]): boolean {
  return annotations.some((annotation) =>
    annotation.level === "failure" && !GENERIC_EXIT_CODE_RE.test(annotation.message.trim()));
}

const enrichFailedCheck = Effect.fnUntraced(function* (options: {
  token: Redacted.Redacted<string>;
  owner: string;
  repo: string;
  check: GithubPullRequestCheck;
}) {
  const { token, owner, repo, check } = options;
  const github = yield* GithubApi;
  const summary = summarizeCheckOutput(check);
  const baseFailure: ThreadPullRequestCheckFailure = {
    name: check.name,
    description: check.description,
    ...(check.url ? { url: check.url } : {}),
    ...(summary ? { summary } : {}),
  };

  if (check.checkRunId === undefined) return baseFailure;

  const checkRunId = check.checkRunId;
  const enriched = yield* Effect.gen(function* () {
    const rawAnnotations = yield* github.checkRunAnnotations(token, owner, repo, checkRunId).pipe(
      Effect.orElseSucceed((): GithubCheckAnnotation[] => []),
    );
    const prioritized = [
      ...rawAnnotations.filter((item) => item.level === "failure"),
      ...rawAnnotations.filter((item) => item.level === "warning"),
      ...rawAnnotations.filter((item) => item.level !== "failure" && item.level !== "warning"),
    ];
    const annotations = prioritized.slice(0, MAX_ANNOTATIONS_PER_CHECK);

    let logTail: string | undefined;
    if (check.isGithubActions && !summary && !hasActionableAnnotation(annotations)) {
      const rawLog = yield* github.checkRunLogs(token, owner, repo, checkRunId).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      logTail = rawLog ? cleanCiLogTail(rawLog) : undefined;
    }

    const formattedAnnotations = annotations.map(formatAnnotation);
    return {
      ...baseFailure,
      ...(formattedAnnotations.length > 0 ? { annotations: formattedAnnotations } : {}),
      ...(logTail ? { logTail } : {}),
    } satisfies ThreadPullRequestCheckFailure;
  }).pipe(Effect.timeoutOption(CI_ENRICH_CHECK_TIMEOUT));

  return Option.getOrElse(enriched, () => baseFailure);
});

export const loadPullRequestChecksSummary = Effect.fn("loadPullRequestChecksSummary")(function* (options: {
  token: Redacted.Redacted<string>;
  owner: string;
  repo: string;
  headSha: string;
}) {
  const result = yield* GithubApi.use((github) =>
    github.pullRequestChecks(options.token, options.owner, options.repo, options.headSha));
  return summarizePullRequestChecks(result);
});

export const loadThreadPullRequestCiContext = Effect.fn("loadThreadPullRequestCiContext")(function* (options: {
  project: Pick<Doc<"projects">, "repoOwner" | "repoName">;
  thread: Pick<Doc<"threads">, "pullRequestNumber" | "gitStatus">;
}) {
  const prNumber = resolveThreadPullRequestNumber(options.thread);
  if (prNumber === undefined) return undefined;

  const { repoOwner: owner, repoName: repo } = options.project;

  const loaded = yield* Effect.gen(function* () {
    const base = yield* Effect.gen(function* () {
      const token = yield* currentUserGithubToken;
      const github = yield* GithubApi;
      const detail = yield* github.pullRequestDetail(token, owner, repo, prNumber);
      const state: ThreadPullRequestCiContext["state"] = detail.mergedAt ? "merged" : detail.state;
      if (state !== "open") {
        return { token, detail, state, checksResult: undefined };
      }
      const checksResult = yield* github.pullRequestChecks(token, owner, repo, detail.headSha);
      return { token, detail, state, checksResult };
    }).pipe(Effect.timeoutOption(CI_BASE_TIMEOUT));

    if (Option.isNone(base)) return undefined;
    const { token, detail, state, checksResult } = base.value;

    if (!checksResult) {
      return {
        number: detail.number,
        title: detail.title,
        url: detail.htmlUrl,
        state,
        draft: detail.draft,
        headSha: detail.headSha,
        baseRef: detail.baseRef,
        headRef: detail.headRef,
        checks: {
          total: 0,
          passed: 0,
          failed: 0,
          pending: 0,
          neutral: 0,
          truncated: false,
        },
        failures: [],
      } satisfies ThreadPullRequestCiContext;
    }

    const summary = summarizePullRequestChecks(checksResult);
    const failingChecks = checksResult.checks
      .filter((check) => check.status === "failure")
      .slice(0, MAX_FAILURE_DETAILS);
    const failures = failingChecks.length > 0
      ? yield* Effect.forEach(
          failingChecks,
          (check) => enrichFailedCheck({ token, owner, repo, check }),
          { concurrency: MAX_FAILURE_DETAILS },
        )
      : [];

    return {
      number: detail.number,
      title: detail.title,
      url: detail.htmlUrl,
      state,
      draft: detail.draft,
      headSha: detail.headSha,
      baseRef: detail.baseRef,
      headRef: detail.headRef,
      ...(detail.state === "open" && (detail.mergeable === false || detail.mergeableState === "dirty")
        ? { mergeConflicts: true }
        : {}),
      checks: {
        total: summary.total,
        passed: summary.passed,
        failed: summary.failed,
        pending: summary.pending,
        neutral: summary.neutral,
        truncated: summary.truncated,
      },
      failures,
    } satisfies ThreadPullRequestCiContext;
  }).pipe(Effect.result);

  if (loaded._tag === "Failure") {
    const failure = loaded.failure;
    if (failure._tag !== "GithubConnectionError" && failure._tag !== "Unauthorized") {
      yield* Effect.logWarning(
        "Could not load pull request CI context for agent turn",
        safeErrorMessage(failure, "GitHub unavailable."),
      );
    }
    return undefined;
  }

  return loaded.success;
});
