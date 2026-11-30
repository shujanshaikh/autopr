export function repositoryPullRequestNumber(href: string, repository: { owner: string; name: string }) {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || (url.hostname !== "github.com" && url.hostname !== "www.github.com")) return undefined;
  const [owner, name, kind, number] = url.pathname.split("/").filter(Boolean);
  if (kind !== "pull" || !number || !/^\d+$/.test(number)) return undefined;
  if (owner?.toLowerCase() !== repository.owner.toLowerCase() || name?.toLowerCase() !== repository.name.toLowerCase()) return undefined;
  return Number(number);
}
