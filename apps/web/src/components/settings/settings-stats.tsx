import { cn } from "@autopr/ui/lib/utils";
import { Skeleton } from "@autopr/ui/components/skeleton";
import type { WorkspaceProject } from "#/components/workspace-sidebar";
import type { WorkspaceSandboxCost } from "./settings-billing";

interface SettingsStatsProps {
  projects: WorkspaceProject[] | undefined;
  sandboxCosts: WorkspaceSandboxCost[] | undefined;
}

export function SettingsStats({ projects, sandboxCosts }: SettingsStatsProps) {
  const projectCount = projects?.length ?? 0;
  const readyCount =
    projects?.filter((p) => p.sandboxStatus === "ready").length ?? 0;
  const runningCount =
    projects?.filter((p) => p.sandboxRuntimeStatus === "started").length ?? 0;

  const totalSpend =
    sandboxCosts?.reduce((sum, row) => {
      const cost = row.finalTotalPrice ?? row.latestTotalPrice ?? 0;
      return sum + cost;
    }, 0) ?? 0;

  const loading = projects === undefined;

  return (
    <section className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
      <StatCard
        label="Projects"
        value={projectCount}
        loading={loading}
      />
      <StatCard
        label="Ready"
        value={readyCount}
        loading={loading}
      />
      <StatCard
        label="Running now"
        value={runningCount}
        loading={loading}
      />
      <StatCard
        label="Total spend"
        value={`$${totalSpend.toFixed(2)}`}
        loading={sandboxCosts === undefined}
        isCurrency
      />
    </section>
  );
}

function StatCard({
  label,
  value,
  loading,
  isCurrency,
}: {
  label: string;
  value: number | string;
  loading: boolean;
  isCurrency?: boolean;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-border/70 bg-card/40 px-4 py-3">
      <p className="truncate text-xs text-muted-foreground">
        {label}
      </p>
      {loading ? (
        <Skeleton className="mt-1.5 h-8 w-16" />
      ) : (
        <p
          className={cn(
            "mt-1 truncate font-medium tabular-nums tracking-tight",
            isCurrency ? "text-xl" : "text-2xl",
          )}
        >
          {value}
        </p>
      )}
    </div>
  );
}
