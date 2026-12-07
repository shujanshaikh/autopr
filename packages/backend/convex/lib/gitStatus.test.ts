import {
  attachGitNumstat,
  parseGitNumstat,
  parseGitStatusPorcelainV2,
} from "./gitStatus";
import { describe, expect, it } from "vite-plus/test";

const oid = "1234567890abcdef1234567890abcdef12345678";

function porcelain(...records: string[]) {
  return `${records.join("\0")}\0`;
}

describe("Git porcelain parsing", () => {
  it("parses a clean synchronized branch", () => {
    const parsed = parseGitStatusPorcelainV2(porcelain(
      `# branch.oid ${oid}`,
      "# branch.head autopr/fix-login",
      "# branch.upstream origin/autopr/fix-login",
      "# branch.ab +0 -0",
    ));

    expect(parsed).toMatchObject({
      currentBranch: "autopr/fix-login",
      detachedHead: false,
      upstream: "origin/autopr/fix-login",
      aheadCount: 0,
      behindCount: 0,
      changedFiles: [],
    });
  });

  it("parses ahead, behind, and changed-file records with numstat", () => {
    const parsed = parseGitStatusPorcelainV2(porcelain(
      `# branch.oid ${oid}`,
      "# branch.head autopr/fix-login",
      "# branch.upstream origin/autopr/fix-login",
      "# branch.ab +2 -1",
      `1 .M N... 100644 100644 100644 ${oid} ${oid} src/login form.ts`,
      "? src/new-file.ts",
    ));
    const files = attachGitNumstat(parsed.changedFiles, parseGitNumstat(
      "12\t3\tsrc/login form.ts\n-\t-\tsrc/image.png",
    ));

    expect(parsed).toMatchObject({ aheadCount: 2, behindCount: 1 });
    expect(files).toEqual([
      {
        path: "src/login form.ts",
        indexStatus: " ",
        workingTreeStatus: "M",
        additions: 12,
        deletions: 3,
      },
      {
        path: "src/new-file.ts",
        indexStatus: " ",
        workingTreeStatus: "?",
      },
    ]);
  });

  it("parses detached HEAD", () => {
    expect(parseGitStatusPorcelainV2(porcelain(
      `# branch.oid ${oid}`,
      "# branch.head (detached)",
    ))).toMatchObject({
      currentBranch: undefined,
      detachedHead: true,
      localHeadSha: oid,
      aheadCount: null,
      behindCount: null,
    });
  });
});
