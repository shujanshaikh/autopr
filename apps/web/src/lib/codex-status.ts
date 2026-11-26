import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";

export type CodexStatus = {
  connected: boolean;
  email?: string;
  accountId?: string;
  name?: string;
  plan?: string;
  models?: string[];
};

const codexStatusQueryKey = ["codex", "status"] as const;

export function useCodexStatus(enabled: boolean) {
  return useQuery({
    queryKey: codexStatusQueryKey,
    enabled,
    retry: false,
    queryFn: () => fetchJson<CodexStatus>("/api/codex/status"),
  });
}
