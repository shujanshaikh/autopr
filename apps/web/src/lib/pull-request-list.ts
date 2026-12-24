import type { GithubOpenPullRequests, GithubPullRequestListItem } from "#/lib/github-api";
import { pullRequestState } from "#/lib/pull-request-review";

export type PullRequestFilter = "open" | "draft" | "merged" | "closed" | "all";

export type PullRequestList = ReturnType<typeof pullRequestList>;

export const isOpenFilter = (filter: PullRequestFilter) => filter === "open" || filter === "draft";

function newestVersions(pulls: readonly GithubPullRequestListItem[]) {
  const byNumber = new Map<number, GithubPullRequestListItem>();
  for (const pull of pulls) {
    const known = byNumber.get(pull.number);
    if (!known || pull.updatedAt > known.updatedAt) byNumber.set(pull.number, pull);
  }
  return [...byNumber.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function pullRequestList(open: GithubOpenPullRequests | undefined, all: readonly GithubPullRequestListItem[] | undefined) {
  const openPulls = open?.pulls ?? [];
  const openComplete = open !== undefined && openPulls.length >= open.totals.open;
  const openNumbers = new Set(openPulls.map((pull) => pull.number));
  const rows = newestVersions([...openPulls, ...(all ?? [])]);
  const openRows = rows.filter((pull) => pull.state === "open" && (!openComplete || openNumbers.has(pull.number)));
  const allRows = all ? rows : [];
  const count = (pulls: readonly GithubPullRequestListItem[], state: PullRequestFilter) =>
    pulls.filter((pull) => pullRequestState(pull) === state).length;
  const counts: Record<PullRequestFilter, number> = {
    open: count(openRows, "open"),
    draft: count(openRows, "draft"),
    merged: open?.totals.merged ?? count(allRows, "merged"),
    closed: open?.totals.closed ?? count(allRows, "closed"),
    all: open ? open.totals.open + open.totals.merged + open.totals.closed : allRows.length,
  };
  const latestNumber = all ? allRows[0]?.number : open?.latestNumber;
  const openPaged = open !== undefined && !openComplete;

  return {
    counts,
    openPaged,
    countsPartial: openPaged && openRows.length < open.totals.open,
    latestNumber,
    rows: (filter: PullRequestFilter) => {
      if (filter === "all") return allRows;
      return (isOpenFilter(filter) ? openRows : allRows).filter((pull) => pullRequestState(pull) === filter);
    },
    settled: (filter: PullRequestFilter) => all !== undefined || (isOpenFilter(filter) && openComplete && counts.all > 0),
  };
}
