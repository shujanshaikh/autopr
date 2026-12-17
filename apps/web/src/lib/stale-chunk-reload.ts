const lastReloadKey = "autopr:stale-chunk-reload";
const reloadCooldownMs = 10_000;

let reloadPending = false;

export function isChunkLoadError(error: unknown) {
  return error instanceof Error && (
    error.message.startsWith("Failed to fetch dynamically imported module") ||
    error.message.startsWith("error loading dynamically imported module") ||
    error.message.startsWith("Importing a module script failed") ||
    error.message.startsWith("Unable to preload CSS for ")
  );
}

export function staleChunkReloadPending() {
  return reloadPending;
}

function readLastReload() {
  try {
    return Number(window.sessionStorage.getItem(lastReloadKey)) || 0;
  } catch {
    return 0;
  }
}

function writeLastReload(time: number) {
  try {
    window.sessionStorage.setItem(lastReloadKey, String(time));
    return true;
  } catch {
    return false;
  }
}

export function reloadForStaleChunk(error: unknown) {
  if (reloadPending || !isChunkLoadError(error) || typeof window === "undefined" || !window.navigator.onLine) return;
  const now = Date.now();
  if (now - readLastReload() < reloadCooldownMs || !writeLastReload(now)) return;
  reloadPending = true;
  window.location.reload();
}
