const SERVE_SAVED_PAGES = true;

const DATABASE = "autopr-saved-data";
const RECORDS = "records";
const OWNER_KEY = "autopr.savedDataOwner";
const PAGE_OPENED_KEY = "page-opened";
const PAGE_KEYS = self.IDBKeyRange.bound("page:", "page;");
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1_000;
const LEFT_ALONE_MS = 2 * MAX_AGE_MS;
const DATABASE_TIMEOUT_MS = 500;
const SAVED_PAGE_HEADERS = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" };

function inRecords(run) {
  const answered = new Promise((resolve) => {
    const request = self.indexedDB.open(DATABASE);
    request.onupgradeneeded = () => request.transaction.abort();
    request.onerror = () => resolve(undefined);
    request.onsuccess = () => {
      const database = request.result;
      let answer;
      const finish = (value) => {
        database.close();
        resolve(value);
      };
      try {
        const transaction = database.transaction(RECORDS, "readwrite");
        transaction.oncomplete = () => finish(answer);
        transaction.onabort = () => finish(undefined);
        run(transaction.objectStore(RECORDS), (value) => {
          answer = value;
        });
      } catch {
        finish(undefined);
      }
    };
  });
  const timedOut = new Promise((resolve) => setTimeout(resolve, DATABASE_TIMEOUT_MS));
  return Promise.race([answered, timedOut]).catch(() => undefined);
}

const openSavedPage = (pathname) => inRecords((records, answer) => {
  const owner = records.get(OWNER_KEY);
  const opened = records.get(PAGE_OPENED_KEY);
  const page = records.get(`page:${pathname}`);
  const recentPage = records.openCursor(PAGE_KEYS);
  let leftAlone = false;
  recentPage.onsuccess = () => {
    const cursor = recentPage.result;
    if (!cursor) {
      if (leftAlone) records.clear();
      answer({ unused: true });
      return;
    }
    if (cursor.value.savedAt < Date.now() - LEFT_ALONE_MS) {
      leftAlone = true;
      cursor.continue();
      return;
    }
    const copy = owner.result?.copy;
    if (!copy || opened.result || page.result?.copy !== copy) return;
    if (page.result.savedAt < Date.now() - MAX_AGE_MS) return;
    records.put({ key: PAGE_OPENED_KEY, copy, savedAt: Date.now(), value: "" });
    answer({ html: JSON.parse(page.result.value) });
  };
});

async function answerNavigation(request) {
  const { pathname, search } = new URL(request.url);
  if (pathname === "/callback") {
    await inRecords((records) => records.clear());
    void self.registration.unregister();
  } else if (!search) {
    const saved = await openSavedPage(pathname);
    if (saved?.html) return new Response(saved.html, { headers: SAVED_PAGE_HEADERS });
    if (saved?.unused) void self.registration.unregister();
  }
  return fetch(request);
}

self.addEventListener("install", () => self.skipWaiting());

if (SERVE_SAVED_PAGES) {
  self.addEventListener("fetch", (event) => {
    if (event.request.mode === "navigate" && event.request.method === "GET") {
      event.respondWith(answerNavigation(event.request));
    }
  });
} else {
  self.addEventListener("activate", (event) => event.waitUntil(self.registration.unregister()));
}
