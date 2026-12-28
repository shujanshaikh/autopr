// @vitest-environment jsdom

import { api } from "@autopr/backend/convex/_generated/api";
import { IDBFactory } from "fake-indexeddb";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useQuery } from "convex/react";
import { useLayoutEffect } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const session = vi.hoisted(() => ({ user: { id: "user-1" } as { id: string } | null, loading: false }));
const tokens = vi.hoisted(() => ({
  getAccessToken: vi.fn<() => Promise<string | undefined>>(),
  refresh: vi.fn<() => Promise<string | undefined>>(),
}));

vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud");
vi.mock("@tanstack/react-router", () => ({ useMatches: () => undefined }));
vi.mock("@workos/authkit-tanstack-react-start/client", () => ({
  AuthKitProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => session,
  useAccessToken: () => tokens,
}));

type ClientMessage = {
  type: string;
  tokenType?: string;
  value?: string;
  baseVersion?: number;
  newVersion?: number;
  modifications?: Array<{ type: string; queryId: number }>;
};

const TIMESTAMP = "AAAAAAAAAAA=";
const now = Math.floor(Date.now() / 1000);
const token = (name: string) =>
  ["{}", JSON.stringify({ name, iat: now, exp: now + 300 }), name].map((part) => btoa(part)).join(".");
const accepted = token("accepted");
const tokenOf = (sub: string) => ["{}", JSON.stringify({ sub, iat: now, exp: now + 300 }), sub].map((part) => btoa(part)).join(".");

class FakeConvexSocket extends EventTarget {
  static OPEN = 1;
  static opened: FakeConvexSocket[] = [];
  static queriesByUser: Array<[identity: string, queries: number]> = [];
  static messages: string[] = [];
  static answerAfterMs = 0;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  version = { querySet: 0, identity: 0, ts: TIMESTAMP };
  identity = "nobody";

  constructor() {
    super();
    FakeConvexSocket.opened.push(this);
    queueMicrotask(() => {
      this.readyState = FakeConvexSocket.OPEN;
      this.addEventListener("open", () => this.onopen?.());
      this.dispatchEvent(new Event("open"));
    });
  }

  close() {
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code: 1000 }));
  }

  send(data: string) {
    const message = JSON.parse(data) as ClientMessage;
    FakeConvexSocket.messages.push(message.type);
    if (message.type === "Authenticate") {
      if (message.tokenType === "User" && message.value !== accepted && message.value !== tokenOf("user-1")) {
        return this.reply({ type: "AuthError", error: "refused", baseVersion: message.baseVersion, authUpdateAttempted: true });
      }
      this.identity = message.tokenType === "User" ? "user-1" : "nobody";
      this.advance({ identity: this.version.identity + 1 }, []);
    }
    if (message.type === "ModifyQuerySet") {
      const added = message.modifications?.filter(({ type }) => type === "Add") ?? [];
      if (added.length) FakeConvexSocket.queriesByUser.push([this.identity, added.length]);
      this.advance({ querySet: message.newVersion }, added.map(({ queryId }) => ({
        type: "QueryUpdated", queryId, value: [{ repoFullName: `${this.identity}/app` }], logLines: [], journal: null,
      })));
    }
  }

  advance(next: Partial<typeof this.version>, modifications: unknown[]) {
    const startVersion = this.version;
    this.version = { ...this.version, ...next };
    this.reply({ type: "Transition", startVersion, endVersion: this.version, modifications });
  }

  reply(message: unknown) {
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(message) }), FakeConvexSocket.answerAfterMs);
  }
}

const replace = vi.fn();

function Frame() {
  const projects = useQuery(api.projects.list, {});
  return <p>Frame: {projects ? projects.map(({ repoFullName }) => repoFullName).join() || "empty account" : "loading"}</p>;
}

function Drawn({ path, drawn }: { path: string; drawn: string[] }) {
  useLayoutEffect(() => {
    drawn.push(document.body.textContent);
  }, [path, drawn]);
  return null;
}

function hydrateRootOutsideAct(element: React.ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  const container = document.createElement("div");
  container.innerHTML = renderToString(element);
  hydrateRoot(container, element);
}

async function page() {
  const { Providers } = await import("../providers");
  const { AuthGate } = await import("./auth-gate");
  return <Providers><AuthGate><Frame /></AuthGate></Providers>;
}

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("WebSocket", FakeConvexSocket);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }));
  vi.stubGlobal("location", { pathname: "/project/p1", search: "?settings=models", replace });
  Object.assign(session, { user: { id: "user-1" }, loading: false });
  tokens.getAccessToken.mockReset().mockResolvedValue(accepted);
  tokens.refresh.mockReset().mockResolvedValue(accepted);
  FakeConvexSocket.opened = [];
  FakeConvexSocket.queriesByUser = [];
  FakeConvexSocket.messages = [];
  FakeConvexSocket.answerAfterMs = 0;
  window.localStorage.clear();
  replace.mockClear();
});

afterEach(cleanup);

it("shows the frame before the token arrives, then asks for data in the same breath as signing in", async () => {
  const pending = Promise.withResolvers<string>();
  tokens.getAccessToken.mockReturnValue(pending.promise);
  render(await page());
  expect(screen.getByText("Frame: loading")).toBeDefined();
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(FakeConvexSocket.messages).toEqual([]);

  pending.resolve(accepted);
  await screen.findByText("Frame: user-1/app");
  expect(FakeConvexSocket.messages.slice(0, 3)).toEqual(["Connect", "Authenticate", "ModifyQuerySet"]);
  expect(FakeConvexSocket.queriesByUser).toEqual([["user-1", 1]]);
  expect(FakeConvexSocket.opened).toHaveLength(1);
  expect(replace).not.toHaveBeenCalled();
});

it("sends a user whose session has ended to sign in without asking for anything as nobody", async () => {
  tokens.getAccessToken.mockResolvedValue(undefined);
  tokens.refresh.mockResolvedValue(undefined);
  render(await page());
  await waitFor(() => expect(replace).toHaveBeenCalled());
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(screen.queryByText(/Frame/)).toBeNull();
  expect(FakeConvexSocket.queriesByUser).toEqual([]);
  expect(replace).toHaveBeenCalledExactlyOnceWith("/api/auth/sign-in?returnTo=%2Fproject%2Fp1%3Fsettings%3Dmodels");
});

it("sends a user who signed out in another tab to sign in when the token runs out", async () => {
  render(await page());
  await screen.findByText("Frame: user-1/app");
  tokens.refresh.mockResolvedValue(undefined);
  FakeConvexSocket.opened[0]?.reply({ type: "AuthError", error: "expired", baseVersion: 1, authUpdateAttempted: false });
  await waitFor(() => expect(replace).toHaveBeenCalledOnce());
  expect(screen.queryByText(/Frame/)).toBeNull();
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(FakeConvexSocket.queriesByUser).toEqual([["user-1", 1]]);
});

it("sends a user Convex keeps refusing to sign in once and never shows an empty account", async () => {
  const shown: string[] = [];
  let refreshes = 0;
  tokens.getAccessToken.mockResolvedValue(token("refused"));
  tokens.refresh.mockImplementation(async () => token(`refused-${++refreshes}`));
  const { container } = render(await page());
  new MutationObserver(() => shown.push(container.textContent)).observe(container, { subtree: true, childList: true, characterData: true });
  await waitFor(() => expect(replace).toHaveBeenCalled());
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(container.textContent).not.toContain("Frame");
  expect(shown.join()).not.toMatch(/nobody|empty account/);
  expect(replace).toHaveBeenCalledOnce();
});

it("recovers when only the first token is refused", async () => {
  tokens.getAccessToken.mockResolvedValue(token("refused"));
  render(await page());
  await screen.findByText("Frame: user-1/app");
  expect(replace).not.toHaveBeenCalled();
});

it("asks for the token before drawing the frame", async () => {
  const order: string[] = [];
  tokens.getAccessToken.mockImplementation(async () => {
    await Promise.resolve();
    order.push("token");
    return accepted;
  });
  const { Providers } = await import("../providers");
  const { AuthGate } = await import("./auth-gate");
  const Drawn = () => {
    order.push("frame");
    return null;
  };
  hydrateRootOutsideAct(<Providers><AuthGate><Drawn /></AuthGate></Providers>);
  await vi.waitFor(() => expect(order).toContain("frame"));
  expect(order[0]).toBe("token");
});

it("fills the frame once a failed token request can be answered", async () => {
  tokens.getAccessToken.mockRejectedValueOnce(new Error("Failed to fetch"));
  render(await page());
  expect(screen.getByText("Frame: loading")).toBeDefined();
  await screen.findByText("Frame: user-1/app", undefined, { timeout: 3_000 });
  expect(replace).not.toHaveBeenCalled();
});

it("asks for nothing as nobody when the connection drops and returns before the token arrives", async () => {
  const pending = Promise.withResolvers<string>();
  tokens.getAccessToken.mockReturnValue(pending.promise);
  render(await page());
  await waitFor(() => expect(FakeConvexSocket.opened).toHaveLength(1));
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
  FakeConvexSocket.opened[0]?.close();
  await waitFor(() => expect(FakeConvexSocket.opened).toHaveLength(2), { timeout: 3_000 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(FakeConvexSocket.messages).toEqual([]);

  pending.resolve(accepted);
  await screen.findByText("Frame: user-1/app");
  expect(FakeConvexSocket.messages.slice(0, 3)).toEqual(["Connect", "Authenticate", "ModifyQuerySet"]);
  expect(FakeConvexSocket.queriesByUser).toEqual([["user-1", 1]]);
});

it("asks for nothing as nobody when the connection drops while an ended session is being checked", async () => {
  const pending = Promise.withResolvers<undefined>();
  tokens.getAccessToken.mockResolvedValue(undefined);
  tokens.refresh.mockReturnValue(pending.promise);
  render(await page());
  await waitFor(() => expect(tokens.refresh).toHaveBeenCalled());
  FakeConvexSocket.opened[0]?.close();
  await waitFor(() => expect(FakeConvexSocket.opened).toHaveLength(2), { timeout: 3_000 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(FakeConvexSocket.messages).toEqual([]);

  pending.resolve(undefined);
  await waitFor(() => expect(replace).toHaveBeenCalledOnce());
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(FakeConvexSocket.queriesByUser).toEqual([]);
});

it("does not blank the page when a confirmed user moves to another page", async () => {
  const drawn: string[] = [];
  const { Providers } = await import("../providers");
  const { AuthGate } = await import("./auth-gate");
  const pageAt = (path: string) => <Providers><AuthGate key={path}><Frame /></AuthGate><Drawn path={path} drawn={drawn} /></Providers>;
  const { rerender } = render(pageAt("dashboard"));
  await screen.findByText("Frame: user-1/app");
  drawn.length = 0;
  rerender(pageAt("project"));
  expect(drawn[0]).toContain("Frame");
});

it("keeps the page hidden while it is unknown who is signed in, then sends a visitor to sign in", async () => {
  Object.assign(session, { user: null, loading: true });
  const { rerender } = render(await page());
  expect(screen.queryByText(/Frame/)).toBeNull();
  expect(replace).not.toHaveBeenCalled();
  session.loading = false;
  rerender(await page());
  expect(screen.queryByText(/Frame/)).toBeNull();
  expect(replace).toHaveBeenCalledOnce();
  expect(FakeConvexSocket.opened).toEqual([]);
});

it("leaves the frame out of the server's page and hydrates it without a mismatch", async () => {
  const element = await page();
  const container = document.createElement("div");
  container.innerHTML = renderToString(element);
  expect(container.textContent).not.toContain("Frame");
  const mismatch = vi.fn();
  const root = await act(() => hydrateRoot(container, element, { onRecoverableError: mismatch }));
  await waitFor(() => expect(container.textContent).toContain("Frame: user-1/app"));
  expect(mismatch).not.toHaveBeenCalled();
  act(() => root.unmount());
});

async function savedPage() {
  vi.resetModules();
  const { Providers } = await import("../providers");
  const { AuthGate } = await import("./auth-gate");
  const { useProjects } = await import("#/lib/projects");
  const Projects = () => {
    const { projects, live } = useProjects();
    return <p>{live ? "Live" : "Saved"}: {projects?.map(({ repoFullName }) => repoFullName).join() ?? "nothing"}</p>;
  };
  return <Providers><AuthGate><Projects /></AuthGate></Providers>;
}

const savedKeys = () => new Promise<IDBValidKey[]>((resolve, reject) => {
  const request = window.indexedDB.open("autopr-saved-data");
  request.onerror = () => reject(request.error);
  request.onupgradeneeded = () => request.transaction?.abort();
  request.onsuccess = () => {
    const keys = request.result.transaction("records").objectStore("records").getAllKeys();
    keys.onsuccess = () => resolve(keys.result);
  };
});

async function visitAndLeave() {
  vi.stubGlobal("indexedDB", new IDBFactory());
  tokens.getAccessToken.mockResolvedValue(tokenOf("user-1"));
  tokens.refresh.mockResolvedValue(tokenOf("user-1"));
  render(await savedPage());
  await screen.findByText("Live: user-1/app");
  await waitFor(async () => expect(await savedKeys()).toContain("projects"), { timeout: 3_000 });
  cleanup();
  FakeConvexSocket.messages = [];
}

it("shows the data seen last once the token says whose it is, then live data", async () => {
  await visitAndLeave();
  FakeConvexSocket.answerAfterMs = 200;
  const pending = Promise.withResolvers<string>();
  tokens.getAccessToken.mockReturnValue(pending.promise);
  render(await savedPage());
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(screen.getByText("Saved: nothing")).toBeDefined();
  pending.resolve(tokenOf("user-1"));
  await screen.findByText("Saved: user-1/app");
  await screen.findByText("Live: user-1/app");
});

it("shows nothing of the data seen last when the account changed after the page was made", async () => {
  await visitAndLeave();
  tokens.getAccessToken.mockResolvedValue(tokenOf("user-2"));
  tokens.refresh.mockReturnValue(new Promise(() => {}));
  const element = await savedPage();
  const seen: string[] = [];
  const watcher = new MutationObserver(() => seen.push(document.body.textContent));
  watcher.observe(document.body, { childList: true, characterData: true, subtree: true });
  render(element);
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  watcher.disconnect();
  expect(seen.join()).toContain("Saved: nothing");
  expect(seen.join()).not.toContain("user-1");
  expect(window.localStorage.getItem("autopr.savedDataOwner")).toContain("user-2");
});

it("removes the data seen last when the session has ended", async () => {
  await visitAndLeave();
  tokens.getAccessToken.mockResolvedValue(undefined);
  tokens.refresh.mockResolvedValue(undefined);
  render(await savedPage());
  await waitFor(() => expect(replace).toHaveBeenCalled());
  expect(screen.queryByText(/user-1/)).toBeNull();
  expect(window.localStorage.getItem("autopr.savedDataOwner")).toBeNull();
});
