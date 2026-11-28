// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const navigate = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
}));

const { ProjectPicker } = await import("./project-picker");

const projects = [
  { projectId: "p1", repoFullName: "acme/web" },
  { projectId: "p2", repoFullName: "acme/api" },
];

afterEach(() => {
  cleanup();
  navigate.mockClear();
});

describe("ProjectPicker", () => {
  it("navigates to the chosen project", async () => {
    render(<ProjectPicker projects={projects} activeProjectId="p1" onCreateProject={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Project, currently acme/web" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "api" }));

    expect(navigate).toHaveBeenCalledWith({ to: "/project/$projectId", params: { projectId: "p2" } });
  });

  it("stays put when the active project is chosen and opens the create flow from Add project", async () => {
    const onCreateProject = vi.fn();
    render(<ProjectPicker projects={projects} activeProjectId="p1" onCreateProject={onCreateProject} />);

    fireEvent.click(screen.getByRole("button", { name: "Project, currently acme/web" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "web" }));
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Project, currently acme/web" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add project" }));
    expect(onCreateProject).toHaveBeenCalledTimes(1);
  });

  it("asks a new user to choose a repository", () => {
    const onCreateProject = vi.fn();
    render(<ProjectPicker projects={[]} onCreateProject={onCreateProject} />);

    fireEvent.click(screen.getByRole("button", { name: "Choose a repository" }));

    expect(onCreateProject).toHaveBeenCalledTimes(1);
  });
});
