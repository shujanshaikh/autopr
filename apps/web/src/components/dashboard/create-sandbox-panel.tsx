import { SandboxProviderLabel } from "#/components/sandbox-provider-label";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@autopr/ui/components/command";
import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { cn } from "@autopr/ui/lib/utils";
import {
  isNativeSandboxProvider,
  sandboxProviders,
  type SandboxProvider,
} from "@autopr/backend/convex/lib/sandboxProvider";
import {
  Check,
  ChevronsUpDown,
  ExternalLink,
  GitBranch,
  Loader2,
  Lock,
  RefreshCw,
  Search,
} from "lucide-react";
import { useMemo, useState } from "react";

import { GitHubLogo } from "#/components/icons/github-logo";
import type { GithubAppInstallation, GithubBranch } from "#/lib/github-branches";

import type { GithubRepository } from "./types";

interface CreateSandboxPanelProps {
  isGithubConnected: boolean;
  isConnectingGithub: boolean;
  isLoadingRepos: boolean;
  isRefreshingRepos: boolean;
  isLoadingBranches: boolean;
  isCheckingGithubAppInstallation: boolean;
  isCreating: boolean;
  repositories: GithubRepository[];
  filteredRepositories: GithubRepository[];
  branches: GithubBranch[];
  selectedRepoFullName: string;
  selectedBranch: string;
  selectedSandboxProvider: SandboxProvider;
  repoSearch: string;
  selectedRepo: GithubRepository | undefined;
  githubAppInstallation: GithubAppInstallation | undefined;
  error?: string;
  onConnectGithub: () => void;
  onRefreshRepos: () => void;
  onRepoSearchChange: (value: string) => void;
  onRepoChange: (value: string) => void;
  onBranchChange: (value: string) => void;
  onSandboxProviderChange: (value: SandboxProvider) => void;
  onCreate: () => void;
}

/** Repository, branch, and runtime for a new sandbox, in one column. */
export function CreateSandboxPanel(props: CreateSandboxPanelProps) {
  if (!props.isGithubConnected) {
    return (
      <ConnectGithub isConnecting={props.isConnectingGithub} onConnect={props.onConnectGithub} error={props.error} />
    );
  }

  const { selectedRepo, isCreating } = props;
  const needsGithubApp = Boolean(selectedRepo && props.githubAppInstallation && !props.githubAppInstallation.installed);
  const canCreate = Boolean(
    selectedRepo
      && props.selectedBranch
      && props.githubAppInstallation?.installed
      && !isCreating
      && !props.isLoadingBranches
      && !props.isCheckingGithubAppInstallation,
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6">
      <Field label="Repository">
        <RepositoryPicker {...props} />
      </Field>

      <Field label="Branch">
        <BranchPicker
          branches={props.branches}
          selectedBranch={props.selectedBranch}
          defaultBranch={selectedRepo?.defaultBranch}
          hasRepository={Boolean(selectedRepo)}
          isLoading={Boolean(selectedRepo) && props.isLoadingBranches}
          disabled={!selectedRepo || props.isLoadingBranches || isCreating}
          onBranchChange={props.onBranchChange}
        />
      </Field>

      <Field label="Runtime" hint={runtimeSummary(props.selectedSandboxProvider)}>
        <div role="radiogroup" aria-label="Runtime" className="grid grid-cols-3 gap-2">
          {sandboxProviders.map((provider) => {
            const active = provider === props.selectedSandboxProvider;
            return (
              <button
                key={provider}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={isCreating}
                onClick={() => props.onSandboxProviderChange(provider)}
                className={cn(
                  "inline-flex h-9 items-center justify-center rounded-md border px-2 text-sm transition disabled:opacity-50",
                  active
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-background text-foreground hover:border-foreground/30",
                )}
              >
                <SandboxProviderLabel provider={provider} />
              </button>
            );
          })}
        </div>
      </Field>

      <div className="mt-auto space-y-3">
        {selectedRepo && props.isCheckingGithubAppInstallation ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Checking that Autopr can access {selectedRepo.fullName}
          </p>
        ) : null}
        {needsGithubApp && props.githubAppInstallation ? (
          <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-sm">
            <span className="text-muted-foreground">
              {props.githubAppInstallation.action === "configure"
                ? "Give the Autopr GitHub App access to this repository."
                : "Install the Autopr GitHub App on this repository."}
            </span>
            <a
              href={props.githubAppInstallation.installUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline"
            >
              {props.githubAppInstallation.action === "configure" ? "Grant access" : "Install app"}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </div>
        ) : null}
        {props.error ? (
          <p role="alert" className="text-sm text-destructive">{props.error}</p>
        ) : null}
        <button
          type="button"
          onClick={() => void props.onCreate()}
          disabled={!canCreate}
          className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {isCreating ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {isCreating ? "Creating sandbox…" : "Create sandbox"}
        </button>
      </div>
    </div>
  );
}

function runtimeSummary(provider: SandboxProvider) {
  return isNativeSandboxProvider(provider)
    ? "Desktop, previews, and env vars. Stop pauses it."
    : "Commands, files, and git. Stop pauses it.";
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <span className="block text-sm font-medium text-foreground">{label}</span>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/** Searchable branch list; the default branch is pinned first. */
function BranchPicker({
  branches,
  selectedBranch,
  defaultBranch,
  hasRepository,
  isLoading,
  disabled,
  onBranchChange,
}: {
  branches: GithubBranch[];
  selectedBranch: string;
  defaultBranch: string | undefined;
  hasRepository: boolean;
  isLoading: boolean;
  disabled: boolean;
  onBranchChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const sortedBranches = useMemo(
    () => [...branches].sort((left, right) => Number(right.name === defaultBranch) - Number(left.name === defaultBranch)),
    [branches, defaultBranch],
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        disabled={disabled}
        aria-label={selectedBranch ? `Branch, currently ${selectedBranch}` : "Choose a branch"}
        className="group/branch-trigger flex h-10 w-full items-center gap-2 rounded-md border border-border bg-background px-3 text-left text-sm text-foreground outline-none transition hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-expanded:border-foreground/30"
      >
        <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className={cn("min-w-0 flex-1 truncate", selectedBranch ? "font-mono text-[13px]" : "text-muted-foreground")}>
          {isLoading
            ? "Loading branches…"
            : selectedBranch || (hasRepository ? "No branches available" : "Choose a repository first")}
        </span>
        {!isLoading && selectedBranch && selectedBranch === defaultBranch ? <DefaultBadge /> : null}
        <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        className="w-(--anchor-width) overflow-hidden p-0"
      >
        <Command>
          <div className="p-1.5 pb-0">
            <CommandInput placeholder="Search branches" className="h-8 text-sm" />
          </div>
          <CommandList className="minimal-scrollbar max-h-64 p-1.5">
            <CommandEmpty className="py-8 text-sm text-muted-foreground">No matching branches</CommandEmpty>
            {sortedBranches.map((branch) => (
              <CommandItem
                key={branch.name}
                value={branch.name}
                data-checked={branch.name === selectedBranch ? "true" : "false"}
                onSelect={() => {
                  onBranchChange(branch.name);
                  setOpen(false);
                }}
                className="rounded-md px-2.5"
              >
                <GitBranch className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{branch.name}</span>
                {branch.name === defaultBranch ? <DefaultBadge /> : null}
                {branch.protected ? (
                  <Lock className="size-3.5 text-muted-foreground" aria-label="Protected" />
                ) : null}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function DefaultBadge() {
  return (
    <span className="shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-[10px] font-medium uppercase leading-none tracking-wide text-muted-foreground">
      default
    </span>
  );
}

function RepositoryPicker(props: CreateSandboxPanelProps) {
  const { filteredRepositories: repositories, isLoadingRepos, isCreating } = props;

  return (
    <div className="overflow-hidden rounded-md border border-border bg-background">
      <div className="flex items-center gap-2 border-b border-border px-3">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          value={props.repoSearch}
          onChange={(event) => props.onRepoSearchChange(event.target.value)}
          placeholder="Search repositories"
          aria-label="Search repositories"
          disabled={isCreating}
          className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
        />
        <button
          type="button"
          onClick={() => void props.onRefreshRepos()}
          disabled={isLoadingRepos || isCreating}
          title="Refresh repositories from GitHub"
          aria-label="Refresh repositories from GitHub"
          className="rounded p-1 text-muted-foreground transition hover:text-foreground disabled:opacity-40"
        >
          <RefreshCw className={cn("size-3.5", (isLoadingRepos || props.isRefreshingRepos) && "animate-spin")} aria-hidden="true" />
        </button>
      </div>
      <div role="listbox" aria-label="Repositories" className="minimal-scrollbar h-56 overflow-y-auto p-1">
        {isLoadingRepos && repositories.length === 0 ? (
          <p className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Loading repositories
          </p>
        ) : repositories.length === 0 ? (
          <p className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
            {props.repoSearch
              ? `No repositories match "${props.repoSearch}".`
              : "No repositories yet. Refresh after giving Autopr access on GitHub."}
          </p>
        ) : (
          repositories.map((repository) => {
            const selected = repository.fullName === props.selectedRepoFullName;
            return (
              <button
                key={repository.id}
                type="button"
                role="option"
                aria-selected={selected}
                disabled={isCreating}
                onClick={() => props.onRepoChange(repository.fullName)}
                className={cn(
                  "flex w-full items-center gap-2 rounded px-2.5 py-2 text-left text-sm transition",
                  selected ? "bg-muted text-foreground" : "text-foreground hover:bg-muted/60",
                )}
              >
                <span className="min-w-0 flex-1 truncate">
                  <span className="text-muted-foreground">{repository.owner}/</span>
                  <span className="font-medium">{repository.name}</span>
                </span>
                {repository.private ? (
                  <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private" />
                ) : null}
                <Check className={cn("size-4 shrink-0", selected ? "opacity-100" : "opacity-0")} aria-hidden="true" />
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

function ConnectGithub({ isConnecting, onConnect, error }: { isConnecting: boolean; onConnect: () => void; error?: string }) {
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-12 text-center">
      <span className="inline-flex size-10 items-center justify-center rounded-full border border-border">
        <GitHubLogo className="size-5" aria-hidden="true" />
      </span>
      <div className="space-y-1">
        <h3 className="text-base font-medium text-foreground">Connect GitHub to choose a repository</h3>
        <p className="text-sm text-muted-foreground">Autopr lists your public and private repositories.</p>
      </div>
      <button
        type="button"
        onClick={onConnect}
        disabled={isConnecting}
        className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-5 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-40"
      >
        {isConnecting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
        Connect GitHub
      </button>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}
