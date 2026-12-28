import { useEffect } from "react";

import { savedData } from "#/lib/saved-data";

export const SAVE_PAGES = true;

const SAVED_PAGES = "/project/";
const WORKER_SCOPES = [SAVED_PAGES, "/callback"];
const OPENED_PAGE_SETTLE_MS = 1_000;
const NEXT_PAGE_SETTLE_MS = 10_000;

let openedPageSaved = false;

export async function savePage(pathname: string) {
  if (!savedData.needsPage(pathname)) return;
  await Promise.all(WORKER_SCOPES.map((scope) => navigator.serviceWorker.register("/sw.js", { scope })));
  const response = await fetch(pathname, { cache: "no-store", headers: { Accept: "text/html" } });
  if (response.ok && !response.redirected) savedData.savePage(pathname, await response.text());
}

export function useSavePage(pathname: string, live: boolean) {
  useEffect(() => {
    if (!SAVE_PAGES || !import.meta.env.PROD || !live || !pathname.startsWith(SAVED_PAGES) || !("serviceWorker" in navigator)) return;
    const timer = setTimeout(() => {
      openedPageSaved = true;
      savePage(pathname).catch(() => undefined);
    }, openedPageSaved ? NEXT_PAGE_SETTLE_MS : OPENED_PAGE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [live, pathname]);
}
