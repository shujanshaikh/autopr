// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));

import { ProjectPicker } from "./project-picker";

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function requestUrl(input: RequestInfo | URL) {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function stubGithubFetch() {
  return vi.fn<typeof fetch>(async (input) => {
    const url = requestUrl(input);
    if (url === "/api/github/repositories") {
      return Response.json({
        repositories: [
          { id: 2, name: "other-repo", fullName: "acme/other-repo", owner: "acme", private: false, defaultBranch: "main" },
        ],
      });
    }
    if (url === "/api/github/account") {
      return Response.json({
        status: "connected",
        login: "octocat",
        installUrl: "https://github.com/apps/autopr/installations/new",
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

describe("ProjectPicker", () => {
  const projects = [{ projectId: "project-1", repoFullName: "acme/widget" }];

  it("defers GitHub repository and account fetches until the popover opens and revalidates on refresh", async () => {
    const fetchMock = stubGithubFetch();
    vi.stubGlobal("fetch", fetchMock);

    render(
      <QueryClientProvider client={new QueryClient()}>
        <ProjectPicker projects={projects} activeProjectId="project-1" onAddRepository={vi.fn()} />
      </QueryClientProvider>,
    );

    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Repository, currently acme/widget" }));

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map((call) => requestUrl(call[0]));
      expect(urls).toContain("/api/github/repositories");
      expect(urls).toContain("/api/github/account");
    });

    await screen.findByText("other-repo");
    fireEvent.click(screen.getByText("Refresh from GitHub"));

    await waitFor(() => {
      const repoCalls = fetchMock.mock.calls.filter((call) => requestUrl(call[0]) === "/api/github/repositories");
      expect(repoCalls).toHaveLength(2);
      expect(repoCalls[1]?.[1]).toMatchObject({ cache: "no-cache" });
    });
  });

  it("fetches repositories and account immediately when opened by default", async () => {
    const fetchMock = stubGithubFetch();
    vi.stubGlobal("fetch", fetchMock);

    render(
      <QueryClientProvider client={new QueryClient()}>
        <ProjectPicker projects={projects} defaultOpen onAddRepository={vi.fn()} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map((call) => requestUrl(call[0]));
      expect(urls).toContain("/api/github/repositories");
      expect(urls).toContain("/api/github/account");
    });
  });
});
