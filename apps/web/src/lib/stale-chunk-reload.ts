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

export function reloadForStaleChunk(error: unknown) {
  if (reloadPending || !isChunkLoadError(error) || !window.navigator.onLine) return;

  try {
    const now = Date.now();
    if (now - Number(window.sessionStorage.getItem(lastReloadKey)) < reloadCooldownMs) return;
    window.sessionStorage.setItem(lastReloadKey, String(now));
  } catch {
    return;
  }

  reloadPending = true;
  window.location.reload();
}
