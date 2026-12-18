import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { ChevronDown, GitMerge } from "@autopr/ui/components/icons";

import type { GithubMergeMethod, GithubPullRequestDetail } from "#/lib/github-api";

const METHODS: Array<{ value: GithubMergeMethod; label: string; description: string }> = [
  { value: "squash", label: "Squash and merge", description: "Combine every commit into one on the base branch." },
  { value: "merge", label: "Create a merge commit", description: "Keep every commit and add a merge commit." },
  { value: "rebase", label: "Rebase and merge", description: "Replay each commit onto the base branch." },
];

export function mergeBlocker(detail: GithubPullRequestDetail) {
  if (detail.draft) return "Draft pull requests can't be merged.";
  if (detail.mergeable === false || detail.mergeableState === "dirty") return `Resolve conflicts with ${detail.baseRef} first.`;
  return undefined;
}

export function PullRequestMergeButton({ detail, pending, onMerge }: {
  detail: GithubPullRequestDetail;
  pending: boolean;
  onMerge: (method: GithubMergeMethod) => void;
}) {
  const blocker = mergeBlocker(detail);
  return (
    <span title={blocker} className="inline-flex">
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={Boolean(blocker) || pending}
          render={<button type="button" className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50" />}
        >
          <GitMerge className="size-3.5" aria-hidden="true" />
          {pending ? "Merging…" : "Merge"}
          <ChevronDown className="-mr-0.5 size-3.5 opacity-70" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72 rounded-lg p-1 shadow-lg">
          {METHODS.map((method) => (
            <DropdownMenuItem key={method.value} className="items-start rounded-md px-2.5 py-2" onClick={() => onMerge(method.value)}>
              <span className="min-w-0">
                <span className="block text-[13px] text-foreground">{method.label}</span>
                <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">{method.description}</span>
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
