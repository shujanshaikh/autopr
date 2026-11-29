import { api } from "@autopr/backend/convex/_generated/api";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@autopr/ui/components/dialog";
import { cn } from "@autopr/ui/lib/utils";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useMutation, useQuery } from "convex/react";
import {
  ArrowLeft,
  FlaskConical,
  HardDrive,
  FolderGit2,
  LogOut,
  Moon,
  Receipt,
  Search,
  Settings2,
  Sun,
  type LucideIcon,
} from "lucide-react";
import { useTheme } from "next-themes";
import { useState, type ReactNode } from "react";

import { WorkOSUserButton } from "#/components/auth/workos-user-button";
import { CodexConnectPanel } from "#/components/dashboard/codex-connect-panel";
import { GrokConnectPanel } from "#/components/dashboard/grok-connect-panel";
import { OpenAILogo } from "#/components/icons/openai-logo";
import { useCodexStatus, useGrokStatus } from "#/lib/model-providers";

import { SettingsBilling } from "./settings-billing";
import { SettingsDrive } from "./settings-drive";
import { SettingsLabs } from "./settings-labs";
import { SettingsProjects } from "./settings-projects";
import { SettingsStats } from "./settings-stats";

export type SettingsTab = "general" | "models" | "drive" | "labs" | "projects" | "billing";

export const DEFAULT_SETTINGS_TAB: SettingsTab = "general";

interface SettingsTabDefinition {
  id: SettingsTab;
  label: string;
  group: string;
  description: string;
  keywords: string;
  icon: LucideIcon | typeof OpenAILogo;
}

const SETTINGS_TABS = [
  {
    id: "general",
    label: "General",
    group: "Account",
    description: "Appearance and your account.",
    keywords: "theme dark light appearance account sign out profile",
    icon: Settings2,
  },
  {
    id: "models",
    label: "Models",
    group: "Agents",
    description: "Connect the model providers Autopr can use.",
    keywords: "chatgpt codex openai grok xai provider",
    icon: OpenAILogo,
  },
  {
    id: "drive",
    label: "Drive",
    group: "Agents",
    description: "Instructions, skills, and files every thread in a scope can use, outside Git.",
    keywords: "drive storage files skills instructions agents.md upload history",
    icon: HardDrive,
  },
  {
    id: "labs",
    label: "Labs",
    group: "Agents",
    description: "Try experimental features before they ship.",
    keywords: "experiments demo recording",
    icon: FlaskConical,
  },
  {
    id: "projects",
    label: "Projects",
    group: "Workspace",
    description: "Your repositories and their sandboxes.",
    keywords: "repositories sandboxes overview",
    icon: FolderGit2,
  },
  {
    id: "billing",
    label: "Usage & billing",
    group: "Workspace",
    description: "Sandbox usage and what it costs.",
    keywords: "costs spend boat sandbox",
    icon: Receipt,
  },
] as const satisfies readonly SettingsTabDefinition[];

const SETTINGS_GROUPS = ["Account", "Agents", "Workspace"] as const;

export function isSettingsTab(value: unknown): value is SettingsTab {
  return SETTINGS_TABS.some((tab) => tab.id === value);
}

export function SettingsDialog({
  activeTab,
  onSelect,
  onClose,
}: {
  activeTab: SettingsTab | undefined;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const [shownTab, setShownTab] = useState<SettingsTab>(activeTab ?? DEFAULT_SETTINGS_TAB);
  if (activeTab && activeTab !== shownTab) setShownTab(activeTab);
  if (!activeTab && search) setSearch("");
  const tab = SETTINGS_TABS.find((item) => item.id === shownTab) ?? SETTINGS_TABS[0];
  const query = search.trim().toLowerCase();
  const visibleTabs = SETTINGS_TABS.filter(
    (item) => !query || `${item.label} ${item.description} ${item.keywords}`.toLowerCase().includes(query),
  );

  return (
    <Dialog open={Boolean(activeTab)} onOpenChange={(open) => (!open ? onClose() : null)}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[calc(100dvh-1rem)] w-[calc(100vw-1rem)] max-w-none flex-col gap-0 overflow-hidden rounded-xl bg-background p-0 sm:max-w-none md:flex-row"
      >
        <nav
          aria-label="Settings sections"
          className="flex shrink-0 flex-col gap-3 border-b border-border/70 bg-sidebar p-2.5 md:w-60 md:border-r md:border-b-0"
        >
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 items-center gap-2 rounded-md px-2 text-[13px] font-medium text-foreground/90 outline-none transition-colors hover:bg-foreground/[0.05] focus-visible:bg-foreground/[0.05]"
          >
            <ArrowLeft className="size-4 text-muted-foreground" aria-hidden="true" />
            Settings
          </button>

          <label className="flex h-8 items-center gap-2 rounded-md border border-border/70 bg-background/50 px-2.5 text-muted-foreground focus-within:border-foreground/25">
            <Search className="size-3.5 shrink-0" aria-hidden="true" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search settings"
              aria-label="Search settings"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>

          <div className="flex gap-1 overflow-x-auto md:flex-col md:gap-4 md:overflow-visible">
            {SETTINGS_GROUPS.map((group) => {
              const items = visibleTabs.filter((item) => item.group === group);
              if (items.length === 0) return null;
              return (
                <div key={group} className="flex gap-1 md:flex-col md:gap-px">
                  <p className="hidden px-2 pb-1 text-[11.5px] font-medium text-muted-foreground/80 md:block">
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
                          "flex h-8 shrink-0 items-center gap-2.5 rounded-md px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
                          isActive && "bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.08]",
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

          <SettingsAccountFooter />
        </nav>

        <div className="minimal-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-8 px-5 py-8 sm:px-8 md:py-14">
            <header>
              <DialogTitle className="text-xl font-medium tracking-tight text-foreground">{tab.label}</DialogTitle>
              <DialogDescription className="mt-1 text-[13px]">{tab.description}</DialogDescription>
            </header>
            <SettingsPanel activeTab={tab.id} />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SettingsAccountFooter() {
  const { user } = useAuth();
  const displayName = [user?.firstName, user?.lastName].filter(Boolean).join(" ");

  return (
    <div className="mt-auto hidden min-w-0 items-center gap-2 border-t border-border/60 pt-2.5 md:flex">
      <WorkOSUserButton className="size-8 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-foreground/90">{displayName || "Account"}</span>
        {user?.email ? <span className="block truncate text-[11.5px] text-muted-foreground">{user.email}</span> : null}
      </span>
    </div>
  );
}

export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2.5">
      <h2 className="text-[13px] font-medium text-foreground">{title}</h2>
      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70 bg-card/40">
        {children}
      </div>
    </section>
  );
}

export function SettingsRow({
  label,
  description,
  children,
}: {
  label: string;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-14 items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-foreground">{label}</p>
        {description ? <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{description}</p> : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </div>
  );
}

const THEME_OPTIONS = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
] as const;

function GeneralSettings() {
  const { resolvedTheme, setTheme } = useTheme();
  const { user, signOut } = useAuth();
  const theme = resolvedTheme === "light" ? "light" : "dark";
  const displayName = [user?.firstName, user?.lastName].filter(Boolean).join(" ");

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection title="Appearance">
        <SettingsRow label="Theme" description="Choose how Autopr looks on this device.">
          <div role="radiogroup" aria-label="Theme" className="flex items-center gap-0.5 rounded-md bg-foreground/[0.06] p-0.5">
            {THEME_OPTIONS.map((option) => {
              const Icon = option.icon;
              const selected = theme === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setTheme(option.value)}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-[5px] px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                    selected
                      ? "bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.12)]"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  suppressHydrationWarning
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  {option.label}
                </button>
              );
            })}
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="Account">
        <SettingsRow label={displayName || "Signed in"} description={user?.email ?? "Your WorkOS account."} />
        <SettingsRow label="Sign out" description="End your session on this device.">
          <button
            type="button"
            onClick={() => void signOut({ returnTo: "/" })}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 px-3 text-xs font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <LogOut className="size-3.5" aria-hidden="true" />
            Sign out
          </button>
        </SettingsRow>
      </SettingsSection>
    </div>
  );
}

function SettingsPanel({ activeTab }: { activeTab: SettingsTab }) {
  if (activeTab === "general") return <GeneralSettings />;
  if (activeTab === "projects") return <ProjectSettings />;
  if (activeTab === "models") return <ModelSettings />;
  if (activeTab === "drive") return <SettingsDrive />;
  if (activeTab === "labs") return <LabsSettings />;
  return <BillingSettings />;
}

function ProjectSettings() {
  const projects = useQuery(api.projects.list, {});
  const sandboxCosts = useQuery(api.sandboxCosts.listForCurrentUser, {});
  return (
    <section aria-label="Projects" className="flex flex-col gap-4">
      <SettingsStats projects={projects} sandboxCosts={sandboxCosts} />
      <SettingsProjects projects={projects} />
    </section>
  );
}

function ModelSettings() {
  const codexStatusQuery = useCodexStatus(true);
  const grokStatusQuery = useGrokStatus(true);
  return (
    <section aria-label="Model providers" className="flex flex-col gap-4">
      <div className="overflow-hidden rounded-lg border border-border/70 bg-card/40">
        <CodexConnectPanel
          status={codexStatusQuery.data}
          onStatusChange={() => void codexStatusQuery.refetch()}
        />
      </div>
      <div className="overflow-hidden rounded-lg border border-border/70 bg-card/40">
        <GrokConnectPanel
          status={grokStatusQuery.data}
          onStatusChange={() => void grokStatusQuery.refetch()}
        />
      </div>
    </section>
  );
}

function LabsSettings() {
  const userSettings = useQuery(api.userSettings.get, {});
  const setDemoRecordingExperimentEnabled = useMutation(api.userSettings.setDemoRecordingExperimentEnabled);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const updateDemoRecordingExperimentEnabled = async (enabled: boolean) => {
    setSaving(true);
    setError(undefined);
    try {
      await setDemoRecordingExperimentEnabled({ enabled });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="Labs settings">
      <SettingsLabs
        userSettings={userSettings}
        saving={saving}
        error={error}
        onDemoRecordingExperimentEnabledChange={updateDemoRecordingExperimentEnabled}
      />
    </section>
  );
}

function BillingSettings() {
  const sandboxCosts = useQuery(api.sandboxCosts.listForCurrentUser, {});
  return (
    <section aria-label="Billing settings">
      <SettingsBilling sandboxCosts={sandboxCosts} />
    </section>
  );
}
