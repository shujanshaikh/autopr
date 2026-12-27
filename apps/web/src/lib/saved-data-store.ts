const OWNER_KEY = "autopr.savedDataOwner";
const ENDED_SESSION_KEY = "autopr.savedDataEndedSession";
const DATABASE = "autopr-saved-data";
const RECORDS = "records";
const THREAD_PREFIX = "thread:";
const PAGE_PREFIX = "page:";
const PAGE_OPENED_KEY = "page-opened";
const LIMITED_PREFIXES = [THREAD_PREFIX, PAGE_PREFIX];
const MAX_PER_PREFIX = 12;
const MAX_RECORD_CHARS = 512 * 1_024;
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1_000;
const REWRITE_AFTER_MS = 60 * 60 * 1_000;
const FIRST_WRITE_MS = 1_000;
const WRITE_EVERY_MS = 10_000;
const FORGET_TIMEOUT_MS = 1_000;
const ENDED_SESSION_MS = 60 * 60 * 1_000;

type TokenUser = { userId: string; sessionId?: string; issuedAt?: number };
type Owner = { userId: string; build: string; copy: string; issuedAt?: number };
type SavedRecord = { key: string; copy: string; savedAt: number; value: string };

export const threadRecordKey = (threadId: string) => `${THREAD_PREFIX}${threadId}`;

function readOwner(): Owner | undefined {
  try {
    const owner: unknown = JSON.parse(window.localStorage.getItem(OWNER_KEY) ?? "null");
    return owner && typeof owner === "object" && "userId" in owner && "build" in owner && "copy" in owner
      ? owner as Owner
      : undefined;
  } catch {
    return undefined;
  }
}

function writeOwner(owner: Owner | undefined) {
  try {
    if (owner) window.localStorage.setItem(OWNER_KEY, JSON.stringify(owner));
    else {
      window.localStorage.setItem(OWNER_KEY, "");
      window.localStorage.removeItem(OWNER_KEY);
    }
    return true;
  } catch {
    return false;
  }
}

function writeEndedSession(sessionId: string) {
  try {
    window.localStorage.setItem(ENDED_SESSION_KEY, JSON.stringify({ sessionId, at: Date.now() }));
  } catch {
    return;
  }
}

function sessionEnded({ sessionId }: TokenUser) {
  try {
    const ended = JSON.parse(window.localStorage.getItem(ENDED_SESSION_KEY) ?? "null") as { sessionId: string; at: number } | null;
    return ended !== null && ended.sessionId === sessionId && Math.abs(Date.now() - ended.at) < ENDED_SESSION_MS;
  } catch {
    return false;
  }
}

function anotherUserCameAfter({ userId, issuedAt = Infinity }: TokenUser) {
  const owner = readOwner();
  return owner !== undefined && owner.userId !== userId && (owner.issuedAt ?? 0) > issuedAt;
}

export function tokenUser(token: string): TokenUser | undefined {
  try {
    const claims: unknown = JSON.parse(atob((token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/")));
    if (!claims || typeof claims !== "object" || "act" in claims || !("sub" in claims)) return undefined;
    if (typeof claims.sub !== "string") return undefined;
    return {
      userId: claims.sub,
      sessionId: "sid" in claims && typeof claims.sid === "string" ? claims.sid : undefined,
      issuedAt: "iat" in claims && typeof claims.iat === "number" ? claims.iat : undefined,
    };
  } catch {
    return undefined;
  }
}

declare global {
  interface Window {
    openedFromDeviceFor?: string;
  }
}

const guardSavedPage = ({ copy, userId }: Owner) => `<script>(() => {
  window.openedFromDeviceFor = ${JSON.stringify(userId)};
  const again = () => {
    window.document.documentElement.style.display = "none";
    window.stop();
    window.location.reload();
  };
  const current = () => {
    try { return JSON.parse(window.localStorage.getItem("${OWNER_KEY}"))?.copy === "${copy}"; } catch { return false; }
  };
  if (!current()) return again();
  window.addEventListener("pageshow", ({ persisted }) => { if (persisted && !current()) again(); });
  const missing = ({ target }) => { if ((target.src ?? target.href)?.includes("/assets/")) again(); };
  window.addEventListener("error", missing, true);
  window.addEventListener("load", () => window.removeEventListener("error", missing, true));
})()</script>`;

function openDatabase() {
  return new Promise<IDBDatabase | undefined>((resolve) => {
    try {
      const request = window.indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(RECORDS, { keyPath: "key" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

export class SavedDataStore {
  private started = false;
  private closed = false;
  private writable = false;
  private user: TokenUser | undefined;
  private owner: Owner | undefined;
  private database: Promise<IDBDatabase | undefined> | undefined;
  private loading = Promise.resolve(false);
  private lastWriteAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerAt = Infinity;
  private readonly written = new Set<string>();
  private readonly records = new Map<string, SavedRecord>();
  private readonly parsed = new Map<string, unknown>();
  private readonly pending = new Map<string, () => unknown>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly build: string) {}

  start() {
    if (this.started || typeof window === "undefined") return;
    this.started = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== OWNER_KEY && event.key !== null) return;
      const mine = this.owner !== undefined && readOwner()?.copy === this.owner.copy;
      if (event.newValue === null && mine) void this.forget();
      else if (event.newValue === null || (this.owner && !mine)) this.close();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void this.write();
    });
    const owner = readOwner();
    if (this.user) void this.claim(this.user);
    else if (owner?.build === this.build) void this.load(owner);
  }

  confirmed = () => this.writable;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  read(key: string): unknown {
    if (!this.writable) return undefined;
    if (!this.parsed.has(key)) {
      const record = this.records.get(key);
      if (!record) return undefined;
      try {
        this.parsed.set(key, JSON.parse(record.value));
      } catch {
        this.records.delete(key);
        return undefined;
      }
    }
    return this.parsed.get(key);
  }

  save(key: string, value: () => unknown) {
    if (this.closed) return;
    this.pending.set(key, value);
    this.schedule();
  }

  remove(key: string) {
    this.records.delete(key);
    this.parsed.delete(key);
    this.written.delete(key);
    this.save(key, () => undefined);
  }

  keepOnlyThreads(threadIds: readonly string[]) {
    const kept = new Set(threadIds.map(threadRecordKey));
    for (const key of this.records.keys()) {
      if (key.startsWith(THREAD_PREFIX) && !kept.has(key)) this.remove(key);
    }
  }

  needsPage(pathname: string) {
    if (!this.writable) return false;
    const page = this.records.get(`${PAGE_PREFIX}${pathname}`);
    return !page || page.savedAt < Date.now() - REWRITE_AFTER_MS || this.records.has(PAGE_OPENED_KEY);
  }

  savePage(pathname: string, html: string) {
    const owner = this.owner;
    if (!this.writable || !owner || !html.includes(JSON.stringify(owner.userId))) return;
    if (!html.includes(new URL(this.build).pathname)) {
      for (const key of this.records.keys()) if (key.startsWith(PAGE_PREFIX)) this.remove(key);
    }
    const page = html.replace("<head>", () => `<head>${guardSavedPage(owner)}`);
    this.save(`${PAGE_PREFIX}${pathname}`, () => page);
    this.remove(PAGE_OPENED_KEY);
  }

  signedInWith(token: string) {
    if (typeof window === "undefined") return;
    const user = tokenUser(token);
    if (window.openedFromDeviceFor && window.openedFromDeviceFor !== user?.userId) {
      void this.leaveFor(user?.userId);
      return;
    }
    if (this.closed) return;
    if (!user || (this.user && this.user.userId !== user.userId)) {
      void this.forget();
      return;
    }
    if (this.user) return;
    this.user = user;
    if (this.started) void this.claim(user);
  }

  async forget() {
    this.close();
    if (typeof window === "undefined") return;
    if (this.user?.sessionId) writeEndedSession(this.user.sessionId);
    writeOwner(undefined);
    const cleared = this.transact((records) => records.clear());
    await Promise.race([cleared, new Promise((resolve) => setTimeout(resolve, FORGET_TIMEOUT_MS))]);
  }

  private async leaveFor(userId: string | undefined) {
    if (userId && readOwner()?.userId === userId) this.close();
    else await this.forget();
    window.location.reload();
  }

  private close() {
    this.closed = true;
    this.pending.clear();
    this.drop();
  }

  private drop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = Infinity;
    this.writable = false;
    this.owner = undefined;
    this.records.clear();
    this.parsed.clear();
    this.notify();
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  private load(owner: Owner) {
    this.owner = owner;
    const stored: SavedRecord[] = [];
    this.loading = this.transact((records) => {
      const all = records.getAll();
      all.onsuccess = () => stored.push(...all.result as SavedRecord[]);
    }, "readonly").then((read) => {
      const current = this.owner === owner && readOwner()?.copy === owner.copy;
      if (!read || !current || !stored.some(({ key, copy }) => key === OWNER_KEY && copy === owner.copy)) return false;
      const oldest = Date.now() - MAX_AGE_MS;
      for (const record of stored) {
        if (record.key === OWNER_KEY || record.copy !== owner.copy) continue;
        if (record.savedAt < oldest) this.remove(record.key);
        else this.records.set(record.key, record);
      }
      return true;
    });
    return this.loading;
  }

  private async claim(user: TokenUser) {
    const { userId, issuedAt } = user;
    if (this.owner && this.owner.userId !== userId) this.drop();
    const current = readOwner();
    const mine = current?.userId === userId && current.build === this.build;
    const loaded = mine && await (this.owner?.copy === current.copy ? this.loading : this.load(current));
    if (this.closed || this.writable) return;
    if (!loaded) {
      this.drop();
      if (sessionEnded(user) || anotherUserCameAfter(user)) {
        this.close();
        return;
      }
      const owner = { userId, build: this.build, copy: crypto.randomUUID(), issuedAt };
      if (!writeOwner(owner)) return;
      this.owner = owner;
      const claimed = await this.transact((records) => {
        records.clear();
        records.put({ key: OWNER_KEY, copy: owner.copy, savedAt: Date.now(), value: "" } satisfies SavedRecord);
      });
      if (!claimed || this.owner !== owner) return;
    }
    this.writable = true;
    this.notify();
    this.schedule();
  }

  private schedule() {
    if (!this.writable || this.pending.size === 0) return;
    const soonest = Date.now() + FIRST_WRITE_MS;
    const waitingForFirst = [...this.pending.keys()].some((key) => !this.written.has(key));
    const at = waitingForFirst ? soonest : Math.max(soonest, this.lastWriteAt + WRITE_EVERY_MS);
    if (at >= this.timerAt) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => void this.write(), at - Date.now());
  }

  private async write() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = Infinity;
    const owner = this.owner;
    if (!owner || !this.writable || this.pending.size === 0) return;
    const now = Date.now();
    const changed = new Map<string, SavedRecord | undefined>();
    for (const [key, build] of this.pending) {
      this.written.add(key);
      const value = JSON.stringify(build()) as string | undefined;
      const known = this.records.get(key);
      if (value === undefined || value.length > MAX_RECORD_CHARS) changed.set(key, undefined);
      else if (known?.value !== value || known.savedAt < now - REWRITE_AFTER_MS) {
        changed.set(key, { key, copy: owner.copy, savedAt: now, value });
      }
    }
    this.pending.clear();
    if (changed.size === 0) return;
    this.lastWriteAt = now;
    for (const key of this.overLimit(changed)) changed.set(key, undefined);

    let refused = false;
    const written = await this.transact((records) => {
      const stored = records.get(OWNER_KEY);
      stored.onsuccess = () => {
        refused = (stored.result as SavedRecord | undefined)?.copy !== owner.copy;
        if (refused) return;
        for (const [key, record] of changed) {
          if (record) records.put(record);
          else records.delete(key);
        }
      };
    });
    if (refused && this.owner === owner) this.close();
    if (!written || refused || this.owner !== owner) return;
    for (const [key, record] of changed) {
      this.parsed.delete(key);
      if (record) this.records.set(key, record);
      else this.records.delete(key);
    }
    this.schedule();
  }

  private overLimit(changed: ReadonlyMap<string, SavedRecord | undefined>) {
    const records = [...new Map<string, SavedRecord | undefined>([...this.records, ...changed]).values()];
    return LIMITED_PREFIXES.flatMap((prefix) => records
      .filter((record) => record?.key.startsWith(prefix) === true)
      .sort((left, right) => right!.savedAt - left!.savedAt)
      .slice(MAX_PER_PREFIX)
      .map((record) => record!.key));
  }

  private async transact(run: (records: IDBObjectStore) => void, mode: IDBTransactionMode = "readwrite") {
    const database = await (this.database ??= openDatabase());
    if (!database) return false;
    return new Promise<boolean>((resolve) => {
      try {
        const transaction = database.transaction(RECORDS, mode);
        transaction.oncomplete = () => resolve(true);
        transaction.onabort = () => resolve(false);
        run(transaction.objectStore(RECORDS));
      } catch {
        resolve(false);
      }
    });
  }
}
