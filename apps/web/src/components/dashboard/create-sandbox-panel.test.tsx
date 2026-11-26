// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { CreateSandboxPanel } from "./create-sandbox-panel";

afterEach(cleanup);

describe("CreateSandboxPanel", () => {
  it("keeps a repository error visible while GitHub is disconnected", () => {
    render(
      <CreateSandboxPanel
        isGithubConnected={false}
        isConnectingGithub={false}
        isLoadingRepos={false}
        isRefreshingRepos={false}
        isLoadingBranches={false}
        isCheckingGithubAppInstallation={false}
        isCreating={false}
        repositories={[]}
        filteredRepositories={[]}
        branches={[]}
        selectedRepoFullName=""
        selectedBranch=""
        selectedSandboxProvider="daytona"
        repoSearch=""
        selectedRepo={undefined}
        githubAppInstallation={undefined}
        error="GitHub API rate limit exceeded."
        onConnectGithub={vi.fn()}
        onRefreshRepos={vi.fn()}
        onRepoSearchChange={vi.fn()}
        onRepoChange={vi.fn()}
        onBranchChange={vi.fn()}
        onSandboxProviderChange={vi.fn()}
        onCreate={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Connect GitHub" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("GitHub API rate limit exceeded.");
  });
});
