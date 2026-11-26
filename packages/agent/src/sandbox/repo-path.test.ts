import { describe, expect, it } from "vite-plus/test";

import { sandboxDefaultWorkDir, sandboxUserHome } from "./repo-path";

describe("sandbox provider paths", () => {
  it("uses the AutoPR home for E2B sandboxes", () => {
    expect(sandboxUserHome("e2b")).toBe("/home/autopr");
    expect(sandboxDefaultWorkDir("e2b")).toBe("/home/autopr");
  });

  it("puts SDK projects where each provider keeps them across a stop", () => {
    expect(sandboxDefaultWorkDir("instabox")).toBe("/data/workspace");
    expect(sandboxDefaultWorkDir("boat")).toBe("/home/user");
    expect(sandboxDefaultWorkDir("freestyle")).toBe("/workspace");
  });

  it("keeps Daytona's existing home and workspace root", () => {
    expect(sandboxUserHome("daytona")).toBe("/home/daytona");
    expect(sandboxDefaultWorkDir("daytona")).toBe("/home");
  });
});
