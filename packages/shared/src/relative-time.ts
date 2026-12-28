export function formatRelativeTime(timestamp: number | undefined, { suffix = false, now = Date.now() } = {}) {
  if (!timestamp) return "";
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return suffix ? "just now" : "now";

  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const label = minutes < 60
    ? `${minutes}m`
    : hours < 24
      ? `${hours}h`
      : days < 30
        ? `${days}d`
        : `${Math.floor(days / 30)}mo`;
  return suffix ? `${label} ago` : label;
}
