import type { GitWorkflowPhase, GitWorkflowPhaseResult } from "@autopr/backend/convex/lib/gitWorkflow";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  executeResumableGitWorkflow,
  GitWorkflowPhaseError,
  type GitWorkflowJournal,
  type GitWorkflowPhaseHandlers,
} from "./git-workflow-runner";

const allPhases = ["branch", "validate", "commit", "push", "pull_request"] as const;

function journalInto(results: GitWorkflowPhaseResult[]): GitWorkflowJournal<never, never> {
  const record = (result: GitWorkflowPhaseResult) => Effect.sync(() => {
    results.splice(0, results.length, ...results.filter((item) => item.phase !== result.phase), result);
  });
  return {
    phaseStarted: () => Effect.void,
    phaseCompleted: record,
    phaseFailed: record,
  };
}

const toPhaseError = (error: unknown) => error instanceof GitWorkflowPhaseError
  ? error
  : new GitWorkflowPhaseError({ code: "UNEXPECTED", message: String(error) });

function successfulHandlers(calls: GitWorkflowPhase[]): GitWorkflowPhaseHandlers<GitWorkflowPhaseError, never> {
  const handler = (phase: GitWorkflowPhase) => () => Effect.sync(() => {
    calls.push(phase);
    return { summary: `${phase} complete` };
  });
  return {
    branch: handler("branch"),
    validate: handler("validate"),
    commit: handler("commit"),
    push: handler("push"),
    pull_request: handler("pull_request"),
  };
}

const run = (
  results: GitWorkflowPhaseResult[],
  handlers: GitWorkflowPhaseHandlers<GitWorkflowPhaseError, never>,
  options: { action?: "commit_push_create_pr" | "push_create_pr"; checkpoint?: { commitSha?: string; branch?: string } } = {},
) => executeResumableGitWorkflow({
  action: options.action ?? "commit_push_create_pr",
  phaseResults: [...results],
  checkpoint: options.checkpoint ?? {},
  handlers,
  toPhaseError,
  journal: journalInto(results),
});

describe("executeResumableGitWorkflow", () => {
  it.effect.each(allPhases)("retries from the failed %s phase", (failedPhase) => Effect.gen(function* () {
    const results: GitWorkflowPhaseResult[] = [];
    const firstHandlers = successfulHandlers([]);
    firstHandlers[failedPhase] = () => Effect.fail(new GitWorkflowPhaseError({ code: "INJECTED", message: "Injected failure" }));
    const failure = yield* Effect.flip(run(results, firstHandlers));
    assert.strictEqual(failure.code, "INJECTED");
    assert.strictEqual(results.find((result) => result.phase === failedPhase)?.status, "failed");

    const retryCalls: GitWorkflowPhase[] = [];
    yield* run(results, successfulHandlers(retryCalls));

    assert.deepStrictEqual(retryCalls, allPhases.slice(allPhases.indexOf(failedPhase)));
    assert.isTrue(results.every((result) => result.status === "succeeded"));
  }));

  it.effect("records a defect in a phase as that phase's failure", () => Effect.gen(function* () {
    const results: GitWorkflowPhaseResult[] = [];
    const handlers = successfulHandlers([]);
    handlers.commit = () => Effect.die(new Error("boom"));
    const failure = yield* Effect.flip(run(results, handlers));
    assert.strictEqual(failure.code, "UNEXPECTED");
    assert.deepStrictEqual(results.map((result) => [result.phase, result.status]), [
      ["branch", "succeeded"],
      ["validate", "succeeded"],
      ["commit", "failed"],
    ]);
  }));

  it.effect("treats a duplicate completed request as a no-op", () => Effect.gen(function* () {
    const results: GitWorkflowPhaseResult[] = allPhases.map((phase) => ({ phase, status: "succeeded", startedAt: 1, completedAt: 2 }));
    const calls: GitWorkflowPhase[] = [];
    yield* run(results, successfulHandlers(calls), { checkpoint: { commitSha: "abc" } });
    assert.deepStrictEqual(calls, []);
  }));
});
