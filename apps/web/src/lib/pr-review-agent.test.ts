import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { GithubPullRequestFile } from "#/lib/github-api";
import { buildPullRequestDiff, newFileLines, numberedFilePage, parsePullRequestReview, pullRequestReviewOutcome } from "#/lib/pr-review-agent";

const patch = ["@@ -10,3 +10,4 @@ function f() {", " a", "-b", "+c", "+d", " e"].join("\n");
const file: GithubPullRequestFile = { filename: "src/app.ts", status: "modified", additions: 2, deletions: 1, changes: 3, patch, blobUrl: "u" };

describe("buildPullRequestDiff", () => {
  it("rejects partial file lists and omitted text patches", () => {
    expect(buildPullRequestDiff([file], 2)).toBeUndefined();
    expect(buildPullRequestDiff([{ ...file, patch: undefined }], 1)).toBeUndefined();
    expect(buildPullRequestDiff([file], 1)).toContain(patch);
  });

  it("rejects a diff over the budget even when the first file alone exceeds it", () => {
    const oversized = { ...file, filename: "large.ts", patch: "+".repeat(120_000) };
    expect(buildPullRequestDiff([oversized, file], 2)).toBeUndefined();
    expect(buildPullRequestDiff([file, oversized], 2)).toBeUndefined();
  });
});

describe("newFileLines", () => {
  it("lists the new-file lines a review comment can attach to", () => {
    expect([...newFileLines(patch)]).toEqual([10, 11, 12, 13]);
  });
});

describe("parsePullRequestReview", () => {
  it("reads the JSON object even when the model wraps it in prose or a fence", () => {
    const parsed = parsePullRequestReview('Here you go:\n```json\n{"summary":"ok","findings":[]}\n```');
    expect(Option.getOrUndefined(parsed)).toEqual({ summary: "ok", findings: [] });
    expect(Option.isNone(parsePullRequestReview("no json"))).toBe(true);
    expect(Option.isNone(parsePullRequestReview('{"summary":"x","findings":[{"severity":"fatal","body":"b"}]}'))).toBe(true);
  });
});

describe("pullRequestReviewOutcome", () => {
  it("posts a comment-only review: inline findings on diff lines, the rest in the body, blocking ones recorded", () => {
    const outcome = pullRequestReviewOutcome({
      summary: "One bug.",
      findings: [
        { path: "src/app.ts", line: 11, severity: "blocking", body: "Null dereference." },
        { path: "src/app.ts", line: 99, severity: "nit", body: "Outside the diff." },
      ],
    }, [file], "abc");
    expect(outcome.status).toBe("blocking");
    expect(outcome.findings).toEqual([{ path: "src/app.ts", line: 11, body: "Null dereference." }]);
    expect(outcome.review.commitId).toBe("abc");
    expect(outcome.review.comments).toEqual([
      { path: "src/app.ts", line: 11, body: "<!-- autopr-review-agent -->\n**Blocking**: Null dereference." },
    ]);
    expect(outcome.review.body).toContain("1 blocking issue");
    expect(outcome.review.body).toContain("`src/app.ts:99`: Outside the diff.");
    expect(outcome.review.body.startsWith("<!-- autopr-review-agent -->")).toBe(true);
  });

  it("keeps a blocking finding that arrives after the findings limit", () => {
    const nits = Array.from({ length: 25 }, (_, index) => ({ severity: "nit" as const, body: `nit ${index}` }));
    const outcome = pullRequestReviewOutcome({ summary: "Mostly fine.", findings: [...nits, { severity: "blocking", body: "ships a bug" }] }, [file], "abc");
    expect(outcome.status).toBe("blocking");
    expect(outcome.findings).toEqual([{ body: "ships a bug" }]);
  });

  it("is clean when only nits remain", () => {
    expect(pullRequestReviewOutcome({ summary: "Fine.", findings: [{ severity: "nit", body: "x" }] }, [file], "abc").status).toBe("clean");
  });
});

describe("numberedFilePage", () => {
  it("numbers lines and points at the next page", () => {
    const text = Array.from({ length: 450 }, (_, index) => `line ${index + 1}`).join("\n");
    expect(numberedFilePage(text).split("\n")[0]).toBe("1: line 1");
    expect(numberedFilePage(text)).toContain("nextOffset: 401");
    expect(numberedFilePage(text, 401)).toMatch(/^401: line 401[\s\S]*450: line 450$/);
  });
});
