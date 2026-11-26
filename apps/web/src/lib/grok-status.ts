import { useQuery } from "@tanstack/react-query";

import { fetchJson } from "#/lib/fetch-json";

export type GrokStatus = {
  connected: boolean;
  email?: string;
  name?: string;
  subject?: string;
  models?: string[];
  expiresAt?: number;
};

const grokStatusQueryKey = ["grok", "status"] as const;

export function useGrokStatus(enabled: boolean) {
  return useQuery({
    queryKey: grokStatusQueryKey,
    enabled,
    retry: false,
    queryFn: () => fetchJson<GrokStatus>("/api/grok/status"),
  });
}
