// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CreateSandboxPanel } from "./create-sandbox-panel";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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

  it("searches branches and selects one", async () => {
    const onBranchChange = vi.fn();
    const repository = {
      id: 1, name: "autopr", owner: "acme", fullName: "acme/autopr", private: false,
      htmlUrl: "", cloneUrl: "", defaultBranch: "main",
    };
    render(
      <CreateSandboxPanel
        isGithubConnected
        isConnectingGithub={false}
        isLoadingRepos={false}
        isRefreshingRepos={false}
        isLoadingBranches={false}
        isCheckingGithubAppInstallation={false}
        isCreating={false}
        repositories={[repository]}
        filteredRepositories={[repository]}
        branches={["main", "feat/picker", "fix/delete"].map((name) => ({ name, sha: name, protected: false }))}
        selectedRepoFullName="acme/autopr"
        selectedBranch="main"
        selectedSandboxProvider="daytona"
        repoSearch=""
        selectedRepo={repository}
        githubAppInstallation={{ installed: true, installUrl: "", action: "installed" }}
        onConnectGithub={vi.fn()}
        onRefreshRepos={vi.fn()}
        onRepoSearchChange={vi.fn()}
        onRepoChange={vi.fn()}
        onBranchChange={onBranchChange}
        onSandboxProviderChange={vi.fn()}
        onCreate={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Branch, currently main" }));
    fireEvent.change(await screen.findByPlaceholderText("Search branches"), { target: { value: "fix" } });
    expect(screen.queryByRole("option", { name: /feat\/picker/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /fix\/delete/ }));

    expect(onBranchChange).toHaveBeenCalledWith("fix/delete");
  });

  it("says when a selected repository has no branches", () => {
    const repository = {
      id: 1, name: "empty", owner: "acme", fullName: "acme/empty", private: false,
      htmlUrl: "", cloneUrl: "", defaultBranch: "main",
    };
    render(
      <CreateSandboxPanel
        isGithubConnected
        isConnectingGithub={false}
        isLoadingRepos={false}
        isRefreshingRepos={false}
        isLoadingBranches={false}
        isCheckingGithubAppInstallation={false}
        isCreating={false}
        repositories={[repository]}
        filteredRepositories={[repository]}
        branches={[]}
        selectedRepoFullName="acme/empty"
        selectedBranch=""
        selectedSandboxProvider="daytona"
        repoSearch=""
        selectedRepo={repository}
        githubAppInstallation={undefined}
        onConnectGithub={vi.fn()}
        onRefreshRepos={vi.fn()}
        onRepoSearchChange={vi.fn()}
        onRepoChange={vi.fn()}
        onBranchChange={vi.fn()}
        onSandboxProviderChange={vi.fn()}
        onCreate={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Choose a branch" }).textContent).toContain("No branches available");
  });
});
