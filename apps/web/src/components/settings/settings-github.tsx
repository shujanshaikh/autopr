import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useState } from "react";

import { GitHubLogo } from "#/components/icons/github-logo";
import { SettingsRow, SettingsSection } from "#/components/settings/settings-section";
import { fetchJson } from "#/lib/fetch-json";

export type GithubAccountStatus =
  | { status: "connected" | "reconnect"; login: string; installUrl?: string }
  | { status: "disconnected"; installUrl?: string };

export const GITHUB_ACCOUNT_QUERY_KEY = ["github", "account"];

export function useGithubAccount(enabled = true) {
  return useQuery({
    queryKey: GITHUB_ACCOUNT_QUERY_KEY,
    enabled,
    retry: false,
    staleTime: 60_000,
    queryFn: () => fetchJson<GithubAccountStatus>("/api/github/account"),
  });
}

const buttonClassName =
  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 px-3 text-xs font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50";

function describe(status: GithubAccountStatus | undefined) {
  if (!status) return "Checking your GitHub connection.";
  if (status.status === "connected") return `Signed in as @${status.login}. The agent commits, pushes, and opens pull requests as you.`;
  if (status.status === "reconnect") return `Reconnect needed for @${status.login}. Until then the agent can't push or open pull requests.`;
  return "Connect once so the agent can push and open pull requests as you.";
}

export function SettingsGithub() {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const authorizeFailed = useRouterState({
    select: (state) => new URLSearchParams(state.location.searchStr).get("github") === "failed",
  });
  const [error, setError] = useState<string | undefined>(() => authorizeFailed ? "GitHub didn't connect. Try again." : undefined);
  const statusQuery = useGithubAccount();
  const status = statusQuery.data;

  async function disconnect() {
    setBusy(true);
    setError(undefined);
    try {
      await fetchJson("/api/github/account", { method: "DELETE" });
      queryClient.removeQueries({ queryKey: ["github", "repositories"] });
      queryClient.removeQueries({ queryKey: ["github", "branches"] });
      queryClient.removeQueries({ queryKey: ["github", "installation"] });
      await queryClient.invalidateQueries({ queryKey: GITHUB_ACCOUNT_QUERY_KEY });
    } catch (disconnectError) {
      setError(disconnectError instanceof Error ? disconnectError.message : "Could not disconnect GitHub.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection title="Connection">
      <SettingsRow
        label="Your GitHub account"
        description={
          <>
            {statusQuery.isError ? "Could not load your GitHub connection." : describe(status)}
            {error ? <span className="block text-destructive">{error}</span> : null}
          </>
        }
      >
        {status?.status === "connected" ? (
          <button type="button" disabled={busy} onClick={() => void disconnect()} className={buttonClassName}>
            Disconnect
          </button>
        ) : status ? (
          <a href="/api/github/authorize" className={buttonClassName}>
            <GitHubLogo className="size-3.5" aria-hidden="true" />
            {status.status === "reconnect" ? "Reconnect" : "Connect GitHub"}
          </a>
        ) : null}
      </SettingsRow>
      {status?.installUrl ? (
        <SettingsRow label="Repositories" description="Choose which repositories the Autopr GitHub App can reach. Only those show up in the project picker.">
          <a href={status.installUrl} target="_blank" rel="noreferrer" className={buttonClassName}>
            Manage on GitHub
          </a>
        </SettingsRow>
      ) : null}
    </SettingsSection>
  );
}
