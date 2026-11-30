import { describe, expect, it } from "vite-plus/test";

import { repositoryPullRequestNumber } from "./pull-request-link";

const repository = { owner: "shujanshaikh", name: "Nothing-Website" };

describe("repositoryPullRequestNumber", () => {
  it("reads the number from this repository's pull request links", () => {
    expect(repositoryPullRequestNumber("https://github.com/shujanshaikh/Nothing-Website/pull/8", repository)).toBe(8);
    expect(repositoryPullRequestNumber("https://github.com/ShujanShaikh/nothing-website/pull/8/files#diff-1", repository)).toBe(8);
  });

  it("leaves other links alone", () => {
    expect(repositoryPullRequestNumber("https://github.com/someone/Nothing-Website/pull/8", repository)).toBeUndefined();
    expect(repositoryPullRequestNumber("https://github.com/shujanshaikh/Nothing-Website/issues/8", repository)).toBeUndefined();
    expect(repositoryPullRequestNumber("https://github.com/shujanshaikh/Nothing-Website/compare/main...feature", repository)).toBeUndefined();
    expect(repositoryPullRequestNumber("https://evil.example/shujanshaikh/Nothing-Website/pull/8", repository)).toBeUndefined();
    expect(repositoryPullRequestNumber("not a url", repository)).toBeUndefined();
  });
});
