import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";

import type { PlanWindow } from "#/lib/chatgpt-usage";
import { fetchJson } from "#/lib/fetch-json";
import { HARNESS_STATUS_QUERY_KEY } from "#/lib/model-providers";

const BARS = 10;

export function usePlanWindows() {
  const userId = useAuth().user?.id;
  return useQuery({
    queryKey: [...HARNESS_STATUS_QUERY_KEY, userId, "codex-usage"],
    queryFn: ({ signal }) => fetchJson<PlanWindow[]>("/api/harness/chatgpt?usage", { signal }),
    enabled: Boolean(userId),
    retry: false,
    refetchInterval: ({ state }) => state.data?.length === 0 ? false : 60_000,
    gcTime: 10_000,
  });
}

export function formatPlanReset(resetAt: number) {
  return `Resets ${new Date(resetAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
}

export function PlanMeter({ remaining }: { remaining: number }) {
  return (
    <span aria-hidden className="flex h-3 gap-0.5">
      {Array.from({ length: BARS }, (_, i) => (
        <span key={i} className="w-1 rounded-[1px] bg-foreground/20">
          <span className="block h-full bg-current" style={{ width: `${Math.max(0, Math.min(100, remaining * BARS - i * 100))}%` }} />
        </span>
      ))}
    </span>
  );
}
