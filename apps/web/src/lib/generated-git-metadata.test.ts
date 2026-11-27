import { createSemanticFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { it } from "@effect/vitest";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { Effect, Exit, Schema } from "effect";
import { describe, expect, vi } from "vite-plus/test";

import {
  createPullRequestFallback,
  generateBranchName,
  generateThreadTitle,
  InvalidGeneratedMetadata,
  normalizeGeneratedCommitMessage,
  normalizeGeneratedThreadTitle,
  parseGeneratedMetadata,
} from "./generated-git-metadata";

const { createCodexModel } = vi.hoisted(() => ({ createCodexModel: vi.fn() }));

vi.mock("#/lib/codex-auth-server", () => ({
  createAuthenticatedCodexResponsesModel: createCodexModel,
}));

/** The Codex model is mocked, so nothing reads the services it requires. */
const withMockedModel = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect as Effect.Effect<A, E>;

describe("generated Git metadata", () => {
  it("normalizes concise generated thread titles and bounds fallback prompts", () => {
    expect(normalizeGeneratedThreadTitle('"Improve Git workflow."', "ignored")).toBe(
      "Improve Git workflow",
    );
    expect(
      normalizeGeneratedThreadTitle(
        "",
        "I want you to improve the pull request body and branch naming behavior for this project",
      ),
    ).toBe("improve the pull request body and branch naming");
  });

  it.effect("parses JSON metadata from plain Codex text responses", () => Effect.gen(function* () {
    const schema = Schema.Struct({ title: Schema.String });

    expect(yield* parseGeneratedMetadata('```json\n{"title":"Fix thread titles"}\n```', schema)).toEqual({
      title: "Fix thread titles",
    });
    expect(
      yield* parseGeneratedMetadata(
        'Generated metadata:\n{"title":"Improve branch naming"}\nDone.',
        schema,
      ),
    ).toEqual({ title: "Improve branch naming" });
  }));

  it.effect("rejects malformed plain-text metadata", () => Effect.gen(function* () {
    const exit = yield* Effect.exit(parseGeneratedMetadata("not json", Schema.Struct({ title: Schema.String })));
    expect(exit).toEqual(Exit.fail(new InvalidGeneratedMetadata()));
    expect(new InvalidGeneratedMetadata().message).toBe("Codex returned invalid generated metadata.");
  }));

  it("keeps commit subjects on one safe line", () => {
    expect(
      normalizeGeneratedCommitMessage("Subject: Improve PR metadata.\nExtra explanation"),
    ).toBe("Improve PR metadata");
  });

  it("creates useful PR content without leaking internal thread IDs", () => {
    const pullRequest = createPullRequestFallback({
      headBranch: "autopr/improve-git-workflow",
      commitSummary: "abc1234 Improve Git workflow metadata\ndef5678 Add title generation",
      diffSummary: "3 files changed, 42 insertions(+)",
    });

    expect(pullRequest.title).toBe("Improve Git workflow metadata");
    expect(pullRequest.body).toContain("## Summary");
    expect(pullRequest.body).toContain("- Improve Git workflow metadata");
    expect(pullRequest.body).toContain("## Testing");
    expect(pullRequest.body).not.toContain("AutoPR thread");
  });

  it.effect("streams thread titles because the Codex responses endpoint rejects non-streaming calls", () => Effect.gen(function* () {
    const doGenerate = vi.fn();
    createCodexModel.mockReturnValue(Effect.succeed(
      new MockLanguageModelV3({
        doGenerate,
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "0" },
              { type: "text-delta", id: "0", delta: '{"title":"Fix thread title generation"}' },
              { type: "text-end", id: "0" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 10, text: 10, reasoning: 0 },
                },
              },
            ],
          }),
        }),
      }),
    ));

    expect(yield* withMockedModel(generateThreadTitle({
      request: new Request("http://localhost/api/project/project-1/thread/thread-1"),
      projectId: "project-1",
      threadId: "thread-1",
      message: "the thread title generation keeps failing with a bad request",
    }))).toBe("Fix thread title generation");
    expect(doGenerate).not.toHaveBeenCalled();
  }));

  it.effect("falls back to a branch from the message when Codex is not connected", () => Effect.gen(function* () {
    createCodexModel.mockReturnValue(Effect.fail(new Error("Connect Codex before generating a branch name.")));

    expect(yield* withMockedModel(generateBranchName({
      request: new Request("http://localhost/api/project/project-1/thread/thread-1"),
      projectId: "project-1",
      threadId: "thread-1",
      message: "Fix the flaky login test",
    }))).toBe(createSemanticFeatureBranch("Fix the flaky login test"));
  }));
});
