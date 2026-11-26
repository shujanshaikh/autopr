/** "now", "5m", "3h", "2d", "4mo"; with `suffix`, "just now" and "5m ago". */
export function formatRelativeTime(timestamp: number | undefined, { suffix = false } = {}) {
  if (!timestamp) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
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
