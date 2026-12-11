import { describe, expect, it } from "vite-plus/test";

import { supportedGit } from "./doctor";

describe("the Git check", () => {
  it("accepts Git 2.31 and newer, however the version line is written", () => {
    for (const version of ["git version 2.31.0", "git version 2.53.0", "git version 2.39.5 (Apple Git-154)", "git version 2.47.1.windows.2", "git version 3.0.0"]) {
      expect(supportedGit(version)).toBe(true);
    }
    for (const version of ["git version 2.30.9", "git version 2.25.1", "git version 1.8.3.1", "not git"]) expect(supportedGit(version)).toBe(false);
  });
});
