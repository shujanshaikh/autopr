import { createSemanticFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { it } from "@effect/vitest";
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

const { generateText } = vi.hoisted(() => ({ generateText: vi.fn() }));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/harness-text-server", async () => {
  const { Schema } = await import("effect");
  class TextGenerationError extends Schema.TaggedError<TextGenerationError>()("TextGenerationError", { message: Schema.String }) {}
  return { generateHarnessText: generateText, TextGenerationError };
});

const { TextGenerationError } = await import("#/lib/harness-text-server");

const withMockedHarness = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect as Effect.Effect<A, E>;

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

  it.effect("parses JSON metadata from plain text replies", () => Effect.gen(function* () {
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
    expect(new InvalidGeneratedMetadata().message).toBe("The agent returned invalid generated metadata.");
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

  it.effect("asks the thread's harness for a title and normalizes its JSON reply", () => Effect.gen(function* () {
    generateText.mockReturnValue(Effect.succeed('{"title":"Fix thread title generation."}'));
    expect(yield* withMockedHarness(generateThreadTitle({
      projectId: "project-1",
      threadId: "thread-1",
      message: "the thread title generation keeps failing with a bad request",
    }))).toBe("Fix thread title generation");
    expect(generateText).toHaveBeenLastCalledWith(expect.objectContaining({
      threadId: "thread-1",
      prompt: expect.stringContaining("the thread title generation keeps failing"),
    }));
  }));

  it.effect("falls back to a branch from the message when the harness cannot answer", () => Effect.gen(function* () {
    generateText.mockReturnValue(Effect.fail(new TextGenerationError({ message: "No key." })));
    expect(yield* withMockedHarness(generateBranchName({
      projectId: "project-1",
      threadId: "thread-1",
      message: "Fix the flaky login test",
    }))).toBe(createSemanticFeatureBranch("Fix the flaky login test"));
  }));
});
