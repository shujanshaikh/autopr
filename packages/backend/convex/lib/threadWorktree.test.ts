import { describe, expect, it } from "vite-plus/test";

import { createGeneratedFeatureBranch } from "./threadWorktree";

describe("createGeneratedFeatureBranch", () => {
  it("always starts static branches with autopr/", () => {
    expect(createGeneratedFeatureBranch("faster dashboard", "static")).toBe("autopr/faster-dashboard");
    expect(createGeneratedFeatureBranch("feat/add search", "static")).toBe("autopr/add-search");
    expect(createGeneratedFeatureBranch("refs/heads/autopr/Login Timeout", "static")).toBe("autopr/login-timeout");
  });

  it("keeps a known semantic prefix and falls back to feat/ for anything else", () => {
    expect(createGeneratedFeatureBranch("fix/login timeout", "semantic")).toBe("fix/login-timeout");
    expect(createGeneratedFeatureBranch("Refactor/Auth", "semantic")).toBe("refactor/auth");
    expect(createGeneratedFeatureBranch("feature/add-search", "semantic")).toBe("feat/add-search");
    expect(createGeneratedFeatureBranch("add search", "semantic")).toBe("feat/add-search");
    expect(createGeneratedFeatureBranch("autopr/add-search", "semantic")).toBe("feat/add-search");
  });

  it("keeps the shape a custom instruction asked for while making every part a valid ref", () => {
    expect(createGeneratedFeatureBranch("ABC-123/Login timeout", "custom")).toBe("abc-123/login-timeout");
    expect(createGeneratedFeatureBranch("team/web/fix: crash!", "custom")).toBe("team/web/fix-crash");
    expect(createGeneratedFeatureBranch("login timeout", "custom")).toBe("login-timeout");
    expect(createGeneratedFeatureBranch("/// ..", "custom")).toBe("autopr/project-changes");
  });

  it("stays within Git's branch length limit", () => {
    const long = "word ".repeat(60);
    for (const naming of ["static", "semantic", "custom"] as const) {
      expect(createGeneratedFeatureBranch(long, naming).length).toBeLessThanOrEqual(120);
    }
  });
});
