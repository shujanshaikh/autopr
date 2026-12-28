// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { SavedDataStore } from "./saved-data-store";
import { SAVE_PAGES } from "./saved-page";
import { signedInPage } from "./signed-in-page";

const DAY_MS = 24 * 60 * 60 * 1_000;
const worker = readFileSync(join(import.meta.dirname, "../../public/sw.js"), "utf8");
const token = (sub: string) => ["{}", JSON.stringify({ sub }), "signature"].map((part) => btoa(part)).join(".");
const html = (user = "ada", build = "one") =>
  `<!doctype html><html><head><title>autopr</title></head><body><script>user("${user}")</script><script type="module" src="/assets/${build}.js"></script></body></html>`;

type Listener = (event: object) => void;

function runWorker(source = worker) {
  const listeners = new Map<string, Listener>();
  const unregister = vi.fn(async () => true);
  const network = vi.fn(async (_request: { url: string }) => new Response("from the network"));
  const scope = {
    indexedDB: window.indexedDB,
    IDBKeyRange,
    registration: { unregister },
    skipWaiting: vi.fn(),
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
  };
  new Function("self", "fetch", source)(scope, network);
  const answerTo = async (path: string, request: { mode?: string; method?: string } = {}) => {
    let answer: Promise<Response> | undefined;
    listeners.get("fetch")?.({
      request: { url: `https://autopr.test${path}`, mode: "navigate", method: "GET", ...request },
      respondWith: (response: Promise<Response>) => { answer = response; },
    });
    await vi.advanceTimersByTimeAsync(50);
    return answer;
  };
  const open = async (path: string, request?: { mode?: string; method?: string }) => (await answerTo(path, request))?.text();
  return { listeners, network, unregister, answerTo, open };
}

const written = () => vi.advanceTimersByTimeAsync(1_100);

async function visit(paths: string[], { page = html(), build = "one" } = {}) {
  const store = new SavedDataStore(`https://autopr.test/assets/${build}.js`);
  store.start();
  store.signedInWith(token("ada"));
  await vi.advanceTimersByTimeAsync(50);
  for (const path of paths) store.savePage(path, page);
  await written();
  return store;
}

const storedKeys = () => new Promise<IDBValidKey[]>((resolve) => {
  const request = window.indexedDB.open("autopr-saved-data");
  request.onsuccess = () => {
    const keys = request.result.transaction("records").objectStore("records").getAllKeys();
    keys.onsuccess = () => resolve(keys.result);
  };
});

function openSavedHtml(page: string) {
  const reload = vi.fn();
  const fakeWindow = Object.assign(new EventTarget(), {
    openedFromDeviceFor: undefined as string | undefined,
    document: document.implementation.createHTMLDocument(),
    localStorage: window.localStorage,
    location: { reload },
    stop: vi.fn(),
  });
  const script = /<head><script>([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";
  new Function("window", script)(fakeWindow);
  return { reload, window: fakeWindow };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate", "Date"] });
  vi.stubGlobal("indexedDB", new IDBFactory());
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("opens a page from the device once, and not again until that page has worked", async () => {
  await visit(["/project/p2", "/project/p1"]);
  const { open, network } = runWorker();
  expect(await open("/project/p2")).toContain('user("ada")');
  expect(network).not.toHaveBeenCalled();
  expect(await open("/project/p2")).toBe("from the network");
  expect(await open("/project/p1")).toBe("from the network");

  await visit(["/project/p2"]);
  expect(await open("/project/p1")).toContain('user("ada")');
});

it("opens every page on the new build once one page has seen it", async () => {
  await visit(["/project/p2", "/project/p1"]);
  const { open } = runWorker();
  await open("/project/p2");
  await visit(["/project/p2"], { page: html("ada", "two") });
  expect(await open("/project/p1")).toBe("from the network");
  expect(await open("/project/p2")).toContain("/assets/two.js");
});

it("leaves everything but page opens to the browser", async () => {
  await visit(["/project/p2"]);
  const { open } = runWorker();
  expect(await open("/project/p2", { mode: "cors" })).toBeUndefined();
  expect(await open("/project/p2", { method: "POST" })).toBeUndefined();
  expect(await open("/project/p2?settings=models")).toBe("from the network");
  expect(await open("/project/unknown")).toBe("from the network");
});

it("forgets every page before a sign-in is completed", async () => {
  await visit(["/project/p2"]);
  const { open } = runWorker();
  expect(await open("/callback?code=1")).toBe("from the network");
  expect(await open("/project/p2")).toBe("from the network");
});

it("opens nothing from the device after sign-out, or when it is older than three days", async () => {
  const store = await visit(["/project/p2"]);
  vi.setSystemTime(Date.now() + 4 * DAY_MS);
  expect(await runWorker().open("/project/p2")).toBe("from the network");
  vi.setSystemTime(Date.now() - 4 * DAY_MS);
  void store.forget();
  expect(await runWorker().open("/project/p2")).toBe("from the network");
});

it("goes to the network when the device has no saved data or never answers", async () => {
  expect(await runWorker().open("/project/p2")).toBe("from the network");
  vi.stubGlobal("indexedDB", { open: () => ({}) });
  const { open } = runWorker();
  const answer = open("/project/p2");
  await vi.advanceTimersByTimeAsync(500);
  expect(await answer).toBe("from the network");
});

it("never saves a page that belongs to someone else", async () => {
  await visit(["/project/p2"], { page: html("bob") });
  expect(await runWorker().open("/project/p2")).toBe("from the network");
});

it("reloads a page whose removal was cut short, and one whose files are gone", async () => {
  await visit(["/project/p2"]);
  const page = await runWorker().open("/project/p2") ?? "";
  const working = openSavedHtml(page);
  expect(working.reload).not.toHaveBeenCalled();
  const missing = Object.assign(new Event("error"), {});
  Object.defineProperty(missing, "target", { value: { src: "https://autopr.test/assets/one.js" } });
  working.window.dispatchEvent(missing);
  expect(working.reload).toHaveBeenCalledOnce();

  window.localStorage.clear();
  expect(openSavedHtml(page).reload).toHaveBeenCalledOnce();
});

it("tells the browser not to keep a page from the device, as the server does", async () => {
  await visit(["/project/p2"]);
  const answer = await runWorker().answerTo("/project/p2");
  expect(answer?.headers.get("Cache-Control")).toBe(signedInPage.headers()["Cache-Control"]);
});

it("hides and reloads a page the Back button brings back after a sign-out, and no other", async () => {
  const store = await visit(["/project/p2"]);
  const page = openSavedHtml(await runWorker().open("/project/p2") ?? "");
  const show = (persisted: boolean) => page.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  show(false);
  show(true);
  expect(page.reload).not.toHaveBeenCalled();
  expect(page.window.document.documentElement.style.display).toBe("");

  void store.forget();
  show(true);
  expect(page.reload).toHaveBeenCalledOnce();
  expect(page.window.document.documentElement.style.display).toBe("none");
});

it("reloads a page opened from the device when the token belongs to someone else", async () => {
  await visit(["/project/p2"]);
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("openedFromDeviceFor", openSavedHtml(await runWorker().open("/project/p2") ?? "").window.openedFromDeviceFor);
  const signIn = async (sub: string) => {
    const page = new SavedDataStore("https://autopr.test/assets/one.js");
    page.start();
    page.signedInWith(token(sub));
    await vi.advanceTimersByTimeAsync(50);
  };
  await signIn("ada");
  expect(reload).not.toHaveBeenCalled();
  await signIn("bob");
  expect(reload).toHaveBeenCalledOnce();
  expect(window.localStorage.getItem("autopr.savedDataOwner")).toBeNull();
});

it("reloads the page of the last user when another tab has already signed in the next one", async () => {
  await visit(["/project/p2"]);
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("openedFromDeviceFor", "ada");
  const page = new SavedDataStore("https://autopr.test/assets/one.js");
  page.start();
  await vi.advanceTimersByTimeAsync(50);
  const marker = JSON.stringify({ userId: "bob", build: "https://autopr.test/assets/one.js", copy: "bobs" });
  window.localStorage.setItem("autopr.savedDataOwner", marker);
  window.dispatchEvent(new StorageEvent("storage", { key: "autopr.savedDataOwner", newValue: marker }));

  page.signedInWith(token("bob"));
  await vi.advanceTimersByTimeAsync(50);
  expect(reload).toHaveBeenCalledOnce();
  expect(window.localStorage.getItem("autopr.savedDataOwner")).toBe(marker);
});

it("removes itself when the app has saved no page, or has left its pages alone for six days", async () => {
  const empty = runWorker();
  await visit([]);
  expect(await empty.open("/project/p2")).toBe("from the network");
  expect(empty.unregister).toHaveBeenCalledOnce();

  await visit(["/project/p2"]);
  const left = runWorker();
  vi.setSystemTime(Date.now() + 5 * DAY_MS);
  expect(await left.open("/project/p1")).toBe("from the network");
  expect(left.unregister).not.toHaveBeenCalled();
  vi.setSystemTime(Date.now() + 2 * DAY_MS);
  expect(await left.open("/project/p1")).toBe("from the network");
  expect(left.unregister).toHaveBeenCalledOnce();
  const keys = storedKeys();
  await vi.advanceTimersByTimeAsync(50);
  expect(await keys).toEqual([]);
});

it("keeps everything while any page is recent, even next to one left alone for a week", async () => {
  const store = await visit(["/project/p1"]);
  vi.setSystemTime(Date.now() + 7 * DAY_MS);
  store.savePage("/project/p2", html());
  await vi.advanceTimersByTimeAsync(11_000);
  const { open, unregister } = runWorker();
  expect(await open("/project/p2")).toContain('user("ada")');
  expect(unregister).not.toHaveBeenCalled();
  const kept = storedKeys();
  await vi.advanceTimersByTimeAsync(50);
  expect(await kept).toContain("page:/project/p2");
});

it("fetches a page again after it was opened from the device, but not when it was saved moments ago", async () => {
  vi.stubEnv("PROD", true);
  const page = html().replace("/assets/one.js", join(import.meta.dirname, "saved-data.ts"));
  const fetched = vi.fn(async () => new Response(page));
  const register = vi.fn(async () => undefined);
  vi.stubGlobal("fetch", fetched);
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { register } });
  const openTab = async () => {
    vi.resetModules();
    const [{ savedData }, { savePage }] = await Promise.all([import("./saved-data"), import("./saved-page")]);
    savedData.start();
    savedData.signedInWith(token("ada"));
    await vi.advanceTimersByTimeAsync(50);
    return async (path: string) => {
      await savePage(path);
      await written();
    };
  };

  const first = await openTab();
  await first("/project/p2");
  await first("/project/p1");
  await first("/project/p2");
  expect(fetched).toHaveBeenCalledTimes(2);

  const { open } = runWorker();
  expect(await open("/project/p2")).toContain('user("ada")');
  const second = await openTab();
  await second("/project/p2");
  expect(fetched).toHaveBeenCalledTimes(3);
  await second("/project/p1");
  expect(fetched).toHaveBeenCalledTimes(3);
  expect(await open("/project/p2")).toContain('user("ada")');

  vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1_000);
  await (await openTab())("/project/p1");
  expect(fetched).toHaveBeenCalledTimes(4);
});

it("is switched on or off in the page and in the worker together", () => {
  expect(worker).toContain(`const SERVE_SAVED_PAGES = ${SAVE_PAGES};`);
});

it("can be switched off for everyone by deploying the worker with one word changed", async () => {
  await visit(["/project/p2"]);
  const off = worker.replace("const SERVE_SAVED_PAGES = true;", "const SERVE_SAVED_PAGES = false;");
  expect(off).not.toBe(worker);
  const { listeners, unregister } = runWorker(off);
  expect(listeners.has("fetch")).toBe(false);
  listeners.get("activate")?.({ waitUntil: () => undefined });
  expect(unregister).toHaveBeenCalledOnce();
});
