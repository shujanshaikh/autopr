import type { SandboxProvider } from "@autopr/backend/convex/lib/sandboxProvider";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@autopr/ui/components/dialog";
import { cn } from "@autopr/ui/lib/utils";
import {
  FlaskConical,
  LayoutDashboard,
  Receipt,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { WorkOSUserButton } from "#/components/auth/workos-user-button";
import { CodexConnectPanel } from "#/components/dashboard/codex-connect-dialog";
import type {
  SandboxRuntimeStatus,
  SandboxStatus,
} from "#/components/dashboard/types";
import { GrokConnectPanel } from "#/components/dashboard/grok-connect-panel";
import { CodexLogo } from "#/components/icons/codex-logo";
import { ModeToggle } from "#/components/mode-toggle";
import type { CodexStatus } from "#/lib/codex-status";
import type { GrokStatus } from "#/lib/grok-status";

import { SettingsBilling } from "./settings-billing";
import { SettingsLabs } from "./settings-labs";
import { SettingsProjects } from "./settings-projects";
import { SettingsStats } from "./settings-stats";

export interface WorkspaceProject {
  projectId: string;
  repoFullName: string;
  sandboxProvider?: SandboxProvider;
  sandboxStatus: SandboxStatus;
  sandboxRuntimeStatus?: SandboxRuntimeStatus | null;
  currentBranch?: string | null;
  repoBranch?: string | null;
  defaultBranch?: string | null;
  lastOpenedAt?: number;
  updatedAt: number;
}

export interface WorkspaceSandboxCost {
  _id: string;
  projectId: string;
  sandboxId: string;
  sandboxName?: string;
  repoFullName?: string;
  status: "active" | "pending_finalization" | "finalized";
  sandboxProvider?: SandboxProvider;
  costSource?: "authoritative" | "estimated";
  e2bState?: "running" | "paused" | "killed";
  e2bUsageHistoryComplete?: boolean;
  syncError?: string;
  latestTotalPrice?: number;
  finalTotalPrice?: number;
  sandboxCreatedAt: number;
  deletedAt?: number;
}

export interface WorkspaceUserSettings {
  demoRecordingExperimentEnabled: boolean;
}

export type SettingsTab = "overview" | "models" | "labs" | "billing";

interface SettingsTabDefinition {
  id: SettingsTab;
  label: string;
  group: string;
  description: string;
  icon: LucideIcon | typeof CodexLogo;
}

export const SETTINGS_TABS = [
  {
    id: "overview",
    label: "Overview",
    group: "Workspace",
    description: "Projects and workspace activity.",
    icon: LayoutDashboard,
  },
  {
    id: "models",
    label: "Models",
    group: "Agents",
    description: "Connect the providers Autopr can use.",
    icon: CodexLogo,
  },
  {
    id: "labs",
    label: "Labs",
    group: "Agents",
    description: "Opt in to experimental features.",
    icon: FlaskConical,
  },
  {
    id: "billing",
    label: "Billing",
    group: "Workspace",
    description: "Review sandbox usage and costs.",
    icon: Receipt,
  },
] as const satisfies readonly SettingsTabDefinition[];

const SETTINGS_GROUPS = ["Workspace", "Agents"] as const;

export function isSettingsTab(value: unknown): value is SettingsTab {
  return SETTINGS_TABS.some((tab) => tab.id === value);
}

interface SettingsPanelProps {
  activeTab: SettingsTab;
  projects: WorkspaceProject[] | undefined;
  sandboxCosts: WorkspaceSandboxCost[] | undefined;
  userSettings: WorkspaceUserSettings | undefined;
  userSettingsSaving: boolean;
  userSettingsError?: string;
  onDemoRecordingExperimentEnabledChange: (enabled: boolean) => void | Promise<void>;
  codexStatus?: CodexStatus;
  onCodexStatusChange: () => void;
  grokStatus?: GrokStatus;
  onGrokStatusChange: () => void;
}

/** Settings as a modal over the workspace. `activeTab` undefined means closed. */
export function SettingsDialog({
  activeTab,
  onSelect,
  onClose,
  ...panelProps
}: Omit<SettingsPanelProps, "activeTab"> & {
  activeTab: SettingsTab | undefined;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  // Keep the last tab while the dialog animates out.
  const [shownTab, setShownTab] = useState<SettingsTab>(activeTab ?? "overview");
  if (activeTab && activeTab !== shownTab) setShownTab(activeTab);
  if (!activeTab && search) setSearch("");
  const tab = SETTINGS_TABS.find((item) => item.id === shownTab) ?? SETTINGS_TABS[0];
  const query = search.trim().toLowerCase();
  const visibleTabs = SETTINGS_TABS.filter(
    (item) => !query || `${item.label} ${item.description}`.toLowerCase().includes(query),
  );

  return (
    <Dialog open={Boolean(activeTab)} onOpenChange={(open) => (!open ? onClose() : null)}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(46rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-[min(68rem,calc(100%-2rem))] md:flex-row"
      >
        <nav
          aria-label="Settings sections"
          className="flex shrink-0 flex-col gap-3 border-b border-border bg-sidebar p-2 md:w-60 md:border-r md:border-b-0"
        >
          <label className="flex h-8 items-center gap-2 rounded-md border border-border bg-background/60 px-2.5 text-muted-foreground focus-within:border-foreground/30">
            <Search className="size-3.5 shrink-0" aria-hidden="true" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search"
              aria-label="Search settings"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>

          <div className="flex gap-1 overflow-x-auto md:flex-col md:gap-3 md:overflow-visible">
            {SETTINGS_GROUPS.map((group) => {
              const items = visibleTabs.filter((item) => item.group === group);
              if (items.length === 0) return null;
              return (
                <div key={group} className="flex gap-1 md:flex-col md:gap-0.5">
                  <p className="hidden px-2 pb-1 text-[11px] font-medium text-muted-foreground md:block">
                    {group}
                  </p>
                  {items.map((item) => {
                    const Icon = item.icon;
                    const isActive = item.id === tab.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => onSelect(item.id)}
                        className={cn(
                          "flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
                          isActive && "bg-accent text-foreground",
                        )}
                      >
                        <Icon className="size-4 shrink-0" aria-hidden="true" />
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              );
            })}
            {visibleTabs.length === 0 ? (
              <p className="px-2 py-1.5 text-[13px] text-muted-foreground">No matching settings</p>
            ) : null}
          </div>

          <div className="mt-auto hidden items-center gap-1 md:flex">
            <WorkOSUserButton className="size-8 shrink-0" />
            <ModeToggle className="ml-auto size-8 shrink-0 text-muted-foreground hover:text-foreground" />
          </div>
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border pr-2 pl-5">
            <DialogTitle className="min-w-0 flex-1 truncate text-[13px] font-normal">
              <span className="text-muted-foreground">Settings</span>
              <span className="px-2 text-muted-foreground/60" aria-hidden="true">/</span>
              <span className="text-foreground">{tab.label}</span>
            </DialogTitle>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close settings"
              className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </header>

          <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-6 sm:px-8 sm:py-8">
              <div>
                <h2 className="text-[15px] font-semibold text-foreground">{tab.label}</h2>
                <DialogDescription className="mt-1 text-[13px]">{tab.description}</DialogDescription>
              </div>
              <SettingsPanel activeTab={tab.id} {...panelProps} />
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SettingsPanel({
  activeTab,
  projects,
  sandboxCosts,
  userSettings,
  userSettingsSaving,
  userSettingsError,
  onDemoRecordingExperimentEnabledChange,
  codexStatus,
  onCodexStatusChange,
  grokStatus,
  onGrokStatusChange,
}: SettingsPanelProps) {
  if (activeTab === "overview") {
    return (
      <section aria-label="Workspace overview" className="flex flex-col gap-4">
        <SettingsStats projects={projects} sandboxCosts={sandboxCosts} />
        <SettingsProjects projects={projects} />
      </section>
    );
  }

  if (activeTab === "models") {
    return (
      <section aria-label="Model providers" className="flex flex-col gap-4">
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <CodexConnectPanel
            active
            autoStart={false}
            status={codexStatus}
            onStatusChange={onCodexStatusChange}
          />
        </div>
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <GrokConnectPanel
            active
            status={grokStatus}
            onStatusChange={onGrokStatusChange}
          />
        </div>
      </section>
    );
  }

  if (activeTab === "labs") {
    return (
      <section aria-label="Labs settings">
        <SettingsLabs
          userSettings={userSettings}
          saving={userSettingsSaving}
          error={userSettingsError}
          onDemoRecordingExperimentEnabledChange={onDemoRecordingExperimentEnabledChange}
        />
      </section>
    );
  }

  return (
    <section aria-label="Billing settings">
      <SettingsBilling sandboxCosts={sandboxCosts} />
    </section>
  );
}
