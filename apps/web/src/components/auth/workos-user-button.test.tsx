// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ signOut: vi.fn(async () => undefined), setTheme: vi.fn() }));

vi.mock("@workos/authkit-tanstack-react-start/client", () => ({
  useAuth: () => ({ user: { id: "user-1", firstName: "Ada" }, signOut: mocks.signOut }),
}));
vi.mock("next-themes", () => ({ useTheme: () => ({ theme: "system", setTheme: mocks.setTheme }) }));

import { WorkOSUserButton } from "./workos-user-button";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function openMenu() {
  const onOpenSettings = vi.fn();
  render(<WorkOSUserButton onOpenSettings={onOpenSettings} />);
  fireEvent.click(screen.getByRole("button", { name: "Open user menu" }));
  return onOpenSettings;
}

it.each([
  ["Settings", "general"],
  ["Projects", "projects"],
  ["Models", "models"],
  ["Sandboxes", "sandboxes"],
])("opens the matching settings page from %s", async (name, tab) => {
  const onOpenSettings = openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name }));
  expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith(tab);
});

it("marks the saved mode and changes it", async () => {
  openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Appearance" }));
  expect((await screen.findByRole("menuitemradio", { name: "System" })).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Light" }));
  expect(mocks.setTheme.mock.calls[0]?.[0]).toBe("light");
});

it("opens the Appearance page from All themes", async () => {
  const onOpenSettings = openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Appearance" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "All themes" }));
  expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith("appearance");
});

it("signs out to the landing page", async () => {
  openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));
  await waitFor(() => expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ returnTo: "/" }));
});
