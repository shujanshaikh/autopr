import type { GithubOpenPullRequests, GithubPullRequestListItem } from "#/lib/github-api";
import { pullRequestState } from "#/lib/pull-request-review";

export type PullRequestFilter = "open" | "draft" | "merged" | "closed" | "all";

export type PullRequestList = ReturnType<typeof pullRequestList>;

export const isOpenFilter = (filter: PullRequestFilter) => filter === "open" || filter === "draft";

function union(first: readonly GithubPullRequestListItem[], second: readonly GithubPullRequestListItem[]) {
  const numbers = new Set(first.map((pull) => pull.number));
  return [...first, ...second.filter((pull) => !numbers.has(pull.number))]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function pullRequestList(open: GithubOpenPullRequests | undefined, all: readonly GithubPullRequestListItem[] | undefined) {
  const openPulls = open?.pulls ?? [];
  const openComplete = open !== undefined && openPulls.length >= open.totals.open;
  const openRows = openComplete ? openPulls : union(openPulls, all?.filter((pull) => pull.state === "open") ?? []);
  const allRows = all ? union(all, openPulls) : [];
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
