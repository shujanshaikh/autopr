// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const navigate = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
}));

const { ProjectPicker } = await import("./project-picker");

const projects = [
  { projectId: "p1", repoFullName: "acme/web" },
  { projectId: "p2", repoFullName: "acme/api" },
];

const repository = (id: number, fullName: string) => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, fullName, owner, name, private: false, htmlUrl: "", cloneUrl: "", defaultBranch: "main" };
};

function withQueryClient(children: ReactNode) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {children}
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    repositories: [repository(1, "acme/web"), repository(2, "acme/docs")],
  }), { headers: { "Content-Type": "application/json" } })));
});

afterEach(() => {
  cleanup();
  navigate.mockClear();
  vi.unstubAllGlobals();
});

describe("ProjectPicker", () => {
  it("navigates to the chosen project", async () => {
    render(withQueryClient(<ProjectPicker projects={projects} activeProjectId="p1" onAddRepository={vi.fn()} />));

    fireEvent.click(screen.getByRole("button", { name: "Repository, currently acme/web" }));
    fireEvent.click(await screen.findByRole("option", { name: "api" }));

    expect(navigate).toHaveBeenCalledWith({ to: "/project/$projectId", params: { projectId: "p2" } });
  });

  it("offers GitHub repositories that are not projects yet", async () => {
    const onAddRepository = vi.fn();
    render(withQueryClient(<ProjectPicker projects={projects} activeProjectId="p1" onAddRepository={onAddRepository} />));

    fireEvent.click(screen.getByRole("button", { name: "Repository, currently acme/web" }));
    fireEvent.click(await screen.findByRole("option", { name: "acme/docs" }));

    expect(onAddRepository).toHaveBeenCalledWith(expect.objectContaining({ fullName: "acme/docs" }));
    expect(screen.queryAllByRole("option", { name: "acme/web" })).toHaveLength(0);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("has GitHub repositories ready before the picker opens", async () => {
    render(withQueryClient(<ProjectPicker projects={projects} activeProjectId="p1" onAddRepository={vi.fn()} />));

    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/github/repositories", {}));
  });

  it("asks a new user to choose a repository", () => {
    render(withQueryClient(<ProjectPicker projects={[]} onAddRepository={vi.fn()} />));

    expect(screen.getByRole("button", { name: "Choose a repository" })).toBeTruthy();
  });
});
