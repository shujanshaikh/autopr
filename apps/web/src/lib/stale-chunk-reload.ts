const lastReloadKey = "autopr:stale-chunk-reload";
const reloadCooldownMs = 10_000;

let reloadPending = false;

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

function reloadForStaleChunk() {
  if (reloadPending) return;
  const now = Date.now();
  if (now - readLastReload() < reloadCooldownMs || !writeLastReload(now)) return;
  reloadPending = true;
  window.location.reload();
}

export function reloadOnStaleChunks() {
  window.addEventListener("vite:preloadError", reloadForStaleChunk);
}
