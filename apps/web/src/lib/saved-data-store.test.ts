// @vitest-environment jsdom

import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { SavedDataStore, threadRecordKey, tokenUser } from "./saved-data-store";

const OWNER_KEY = "autopr.savedDataOwner";
const DAY_MS = 24 * 60 * 60 * 1_000;

const token = (claims: object) => ["{}", JSON.stringify(claims), "signature"].map((part) => btoa(part)).join(".");
const ada = token({ sub: "ada" });
const bob = token({ sub: "bob" });

function open(signedInToken?: string, build = "build-1") {
  const store = new SavedDataStore(build);
  store.start();
  if (signedInToken) store.signedInWith(signedInToken);
  return store;
}

const settle = () => vi.advanceTimersByTimeAsync(20);
const written = () => vi.advanceTimersByTimeAsync(1_100);

async function keep(values: Record<string, unknown>) {
  const store = open(ada);
  for (const [key, value] of Object.entries(values)) store.save(key, () => value);
  await written();
  return store;
}

function stored() {
  return new Promise<Array<{ key: string; value: string }>>((resolve, reject) => {
    const request = window.indexedDB.open("autopr-saved-data", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const all = request.result.transaction("records").objectStore("records").getAll();
      all.onsuccess = () => resolve(all.result);
    };
  });
}

async function storedKeys() {
  const records = stored();
  await settle();
  return (await records).map(({ key }) => key).filter((key) => key !== OWNER_KEY).sort();
}

const removedElsewhere = (key: string | null) => window.dispatchEvent(new StorageEvent("storage", { key, newValue: null }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate", "Date"] });
  vi.stubGlobal("indexedDB", new IDBFactory());
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows what was saved on the next open, but only once the token says whose it is", async () => {
  await keep({ threads: ["one"] });
  const next = open();
  const heard = vi.fn();
  next.subscribe(heard);
  await settle();
  expect(next.read("threads")).toBeUndefined();
  expect(heard).not.toHaveBeenCalled();
  next.signedInWith(ada);
  await settle();
  expect(next.read("threads")).toEqual(["one"]);
  expect(next.read("threads")).toBe(next.read("threads"));
  expect(heard).toHaveBeenCalled();
});

it("never shows one user's data to another", async () => {
  await keep({ threads: ["ada's"] });
  const next = open();
  const seen: unknown[] = [];
  next.subscribe(() => seen.push(next.read("threads")));
  await settle();
  next.signedInWith(bob);
  await settle();
  expect(seen.every((value) => value === undefined)).toBe(true);
  next.save("threads", () => ["bob's"]);
  await written();
  const ofBob = open(bob);
  await settle();
  expect(ofBob.read("threads")).toEqual(["bob's"]);
  const ofAda = open(ada);
  await settle();
  expect(ofAda.read("threads")).toBeUndefined();
});

it("stops for good when the user changes during a page's life, and saves nothing of the first user", async () => {
  const page = open();
  page.save("threads", () => ["ada's"]);
  page.signedInWith(ada);
  page.signedInWith(bob);
  await written();
  page.save("threads", () => ["unknown owner"]);
  await written();
  expect(await storedKeys()).toEqual([]);
  expect(window.localStorage.getItem(OWNER_KEY)).toBeNull();
});

it.each([
  ["an impersonated session", token({ sub: "ada", act: { sub: "support" } })],
  ["a token without a user", token({})],
  ["an unreadable token", "nonsense"],
])("removes the copy and saves nothing for %s", async (_name, unusable) => {
  await keep({ threads: ["one"] });
  const page = open();
  await settle();
  page.signedInWith(unusable);
  page.save("threads", () => ["two"]);
  expect(page.read("threads")).toBeUndefined();
  await written();
  expect(await storedKeys()).toEqual([]);
});

it("removes everything on sign-out and keeps nothing that was waiting to be saved", async () => {
  const page = await keep({ threads: ["one"] });
  page.save("threads", () => ["two"]);
  const forgotten = page.forget();
  expect(window.localStorage.getItem(OWNER_KEY)).toBeNull();
  await settle();
  await forgotten;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await storedKeys()).toEqual([]);
});

it("does not show the copy when its removal was cut short", async () => {
  await keep({ threads: ["one"] });
  window.localStorage.removeItem(OWNER_KEY);
  const next = open();
  await settle();
  expect(await storedKeys()).toEqual(["threads"]);
  next.signedInWith(ada);
  await written();
  expect(next.read("threads")).toBeUndefined();
  expect(await storedKeys()).toEqual([]);
});

it("does not show the copy when sign-out happens while it is being read", async () => {
  await keep({ threads: ["one"] });
  const next = open(ada);
  window.localStorage.removeItem(OWNER_KEY);
  await settle();
  expect(next.read("threads")).toBeUndefined();
});

it.each([OWNER_KEY, null])("drops the copy and stops saving when another tab signs out (storage key %s)", async (key) => {
  const other = await keep({ threads: ["one"] });
  const page = open(ada);
  await settle();
  const signedOut = other.forget();
  await settle();
  await signedOut;
  removedElsewhere(key);
  expect(page.read("threads")).toBeUndefined();
  page.save("threads", () => ["too late"]);
  await written();
  expect(await storedKeys()).toEqual([]);
});

it.each([
  ["before its token arrives", async () => undefined],
  ["while it makes its own copy", async (page: SavedDataStore) => page.signedInWith(ada)],
  ["and it hears of it late", async (page: SavedDataStore) => {
    page.signedInWith(ada);
    await settle();
  }],
])("saves nothing in a tab on a new build when another tab signs out %s", async (_name, until) => {
  const other = await keep({ threads: ["one"] });
  const page = open(undefined, "build-2");
  await settle();
  const signedOut = other.forget();
  await settle();
  await signedOut;
  await until(page);
  removedElsewhere(OWNER_KEY);
  page.signedInWith(ada);
  page.save("threads", () => ["after the sign-out"]);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(page.read("threads")).toBeUndefined();
  expect(window.localStorage.getItem(OWNER_KEY)).toBeNull();
  expect(await storedKeys()).toEqual([]);
});

it.each([0, -400 * DAY_MS, 400 * DAY_MS])("saves nothing for a session that ended before the page could hear of it, with a clock that is off by %i ms", async (off) => {
  vi.setSystemTime(Date.now() + off);
  const adaInSession = (sid: string) => token({ sub: "ada", sid });
  const other = open(adaInSession("one"));
  other.save("threads", () => ["one"]);
  await written();
  const signedOut = other.forget();
  await settle();
  await signedOut;
  const late = open(adaInSession("one"));
  late.save("threads", () => ["after the sign-out"]);
  await written();
  expect(window.localStorage.getItem(OWNER_KEY)).toBeNull();
  expect(await storedKeys()).toEqual([]);

  const again = open(adaInSession("two"));
  again.save("threads", () => ["signed in again"]);
  await written();
  expect(await storedKeys()).toEqual(["threads"]);
});

it("saves again an hour after a session was taken for ended, if it is still in use", async () => {
  const inUse = token({ sub: "ada", sid: "one" });
  void open(inUse).forget();
  await vi.advanceTimersByTimeAsync(60 * 60 * 1_000 + 1);
  const page = open(inUse);
  page.save("threads", () => ["one"]);
  await written();
  expect(await storedKeys()).toEqual(["threads"]);
});

it("keeps the next user's copy when a late token of the last user arrives, on the same clock as both tokens", async () => {
  const issued = (sub: string, iat: number) => token({ sub, iat });
  await keep({ threads: ["ada's"] });
  const waiting = open(undefined, "build-2");
  await settle();
  const next = open(issued("bob", 200), "build-2");
  next.save("threads", () => ["bob's"]);
  await written();
  const marker = window.localStorage.getItem(OWNER_KEY);
  waiting.signedInWith(issued("ada", 100));
  waiting.save("threads", () => ["ada's, late"]);
  await written();
  expect(window.localStorage.getItem(OWNER_KEY)).toBe(marker);
  const ofBob = open(issued("bob", 300), "build-2");
  await settle();
  expect(ofBob.read("threads")).toEqual(["bob's"]);

  const back = open(issued("ada", 400), "build-2");
  back.save("threads", () => ["ada's, signed in again"]);
  await written();
  expect(window.localStorage.getItem(OWNER_KEY)).not.toBe(marker);
  expect(await storedKeys()).toEqual(["threads"]);
});

it("tells the other tabs of a sign-out even when there was no copy yet", async () => {
  const set = vi.spyOn(Storage.prototype, "setItem");
  void open().forget();
  expect(set).toHaveBeenCalledWith(OWNER_KEY, "");
  expect(window.localStorage.getItem(OWNER_KEY)).toBeNull();
});

it("removes an earlier copy and saves nothing when a page only ever forgets", async () => {
  await keep({ threads: ["one"] });
  const page = new SavedDataStore("build-2");
  void page.forget();
  page.signedInWith(ada);
  page.save("threads", () => ["two"]);
  await written();
  expect(page.read("threads")).toBeUndefined();
  expect(await storedKeys()).toEqual([]);
});

it("cannot write into another user's copy, even when it missed the change", async () => {
  const page = await keep({ threads: ["ada's"] });
  const other = open(bob);
  other.save("threads", () => ["bob's"]);
  await written();
  page.save("threads", () => ["ada's, later"]);
  await vi.advanceTimersByTimeAsync(20_000);
  const next = open(bob);
  await settle();
  expect(next.read("threads")).toEqual(["bob's"]);
});

it("drops a copy made by another build", async () => {
  await keep({ threads: ["old shape"] });
  const next = open(ada, "build-2");
  await settle();
  expect(next.read("threads")).toBeUndefined();
  await written();
  expect(await storedKeys()).toEqual([]);
});

it("drops what is older than three days", async () => {
  await keep({ threads: ["one"] });
  vi.setSystemTime(Date.now() + 3 * DAY_MS + 60_000);
  const next = open(ada);
  await settle();
  expect(next.read("threads")).toBeUndefined();
  await written();
  expect(await storedKeys()).toEqual([]);
});

it("keeps the 12 threads saved last and drops a record that is too large", async () => {
  const page = await keep({ projects: "x".repeat(600 * 1_024) });
  for (let index = 0; index < 14; index += 1) {
    page.save(threadRecordKey(`t${String(index).padStart(2, "0")}`), () => index);
    await vi.advanceTimersByTimeAsync(11_000);
  }
  expect(await storedKeys()).toEqual(Array.from({ length: 12 }, (_, index) => threadRecordKey(`t${String(index + 2).padStart(2, "0")}`)));
});

it("removes a deleted thread and the threads that are no longer open", async () => {
  const page = await keep({ projects: 1, [threadRecordKey("a")]: 1, [threadRecordKey("b")]: 1, [threadRecordKey("c")]: 1 });
  page.remove(threadRecordKey("a"));
  expect(page.read(threadRecordKey("a"))).toBeUndefined();
  page.keepOnlyThreads(["b"]);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(await storedKeys()).toEqual(["projects", threadRecordKey("b")]);
});

it("writes a busy value at most every ten seconds, and not at all when it did not change", async () => {
  const page = await keep({ threads: 0 });
  const put = vi.spyOn(IDBObjectStore.prototype, "put");
  let built = 0;
  for (let tick = 1; tick <= 200; tick += 1) {
    page.save("threads", () => {
      built += 1;
      return tick;
    });
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(built).toBeLessThanOrEqual(3);
  expect(put.mock.calls.length).toBeLessThanOrEqual(3);

  await vi.advanceTimersByTimeAsync(20_000);
  put.mockClear();
  page.save("threads", () => 200);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(put).not.toHaveBeenCalled();
});

it("saves a thread opened just after a write without waiting for the next busy one", async () => {
  const page = await keep({ threads: 0 });
  page.save("threads", () => 1);
  page.save(threadRecordKey("a"), () => 1);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(await storedKeys()).toEqual([threadRecordKey("a"), "threads"].sort());
});

it("saves what is waiting when the page is hidden", async () => {
  const page = await keep({ threads: ["one"] });
  page.save("threads", () => ["two"]);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  const next = open(ada);
  await settle();
  expect(next.read("threads")).toEqual(["two"]);
});

it.each([
  ["is missing", () => vi.stubGlobal("indexedDB", undefined)],
  ["throws", () => vi.stubGlobal("indexedDB", { open: () => { throw new DOMException("denied", "SecurityError"); } })],
  ["never answers", () => vi.stubGlobal("indexedDB", { open: () => ({}) })],
])("works without a copy when IndexedDB %s, and sign-out still finishes", async (_name, breakStorage) => {
  breakStorage();
  const page = open(ada);
  page.save("threads", () => ["one"]);
  await written();
  expect(page.read("threads")).toBeUndefined();
  const forgotten = page.forget();
  await vi.advanceTimersByTimeAsync(1_100);
  await expect(forgotten).resolves.toBeUndefined();
});

it("works without a copy when localStorage is blocked", async () => {
  vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } });
  const page = await keep({ threads: ["one"] });
  expect(page.read("threads")).toBeUndefined();
  expect(await window.indexedDB.databases()).toEqual([]);
});

it("keeps the last good copy when a write does not fit", async () => {
  const page = await keep({ threads: ["one"] });
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
  page.save("threads", () => ["two"]);
  await vi.advanceTimersByTimeAsync(11_000);
  const next = open(ada);
  await settle();
  expect(next.read("threads")).toEqual(["one"]);
});

it("ignores a damaged record", async () => {
  await keep({ threads: ["one"], projects: ["fine"] });
  const next = open(ada);
  await settle();
  vi.spyOn(JSON, "parse").mockImplementationOnce(() => { throw new SyntaxError("damaged"); });
  expect(next.read("threads")).toBeUndefined();
  expect(next.read("projects")).toEqual(["fine"]);
});

it("reads the user from the token", () => {
  expect(tokenUser(token({ sub: "ada", sid: "one", iat: 7 }))).toEqual({ userId: "ada", sessionId: "one", issuedAt: 7 });
  expect(tokenUser("")).toBeUndefined();
});
