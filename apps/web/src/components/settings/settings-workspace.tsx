import { api } from "@autopr/backend/convex/_generated/api";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@autopr/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@autopr/ui/components/select";
import { Switch } from "@autopr/ui/components/switch";
import { cn } from "@autopr/ui/lib/utils";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useMutation, useQuery } from "convex/react";
import {
  ArrowLeft,
  FlaskConical,
  HardDrive,
  FolderGit2,
  LogOut,
  Pencil,
  Receipt,
  Search,
  Settings2,
  type LucideIcon,
} from "lucide-react";
import { useTheme } from "next-themes";
import { useState, type ComponentProps, type ReactNode } from "react";

import { WorkOSUserButton } from "#/components/auth/workos-user-button";
import { CodexConnectPanel } from "#/components/dashboard/codex-connect-panel";
import { GrokConnectPanel } from "#/components/dashboard/grok-connect-panel";
import { OpenAILogo } from "#/components/icons/openai-logo";
import { useCodexStatus, useGrokStatus } from "#/lib/model-providers";
import { PALETTES, setPalette, usePalette } from "#/lib/palette";
import { SIDEBAR_PAGE_DISPLAY } from "#/lib/sidebar-pages";
import { useUserPreferences } from "#/lib/user-preferences";
import {
  orderedSidebarPages,
  SIDEBAR_PAGES,
  type EnterBehavior,
  type SendBehavior,
  type UserPreferences,
} from "@autopr/backend/convex/lib/userPreferences";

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
    description: "Appearance, interface, input, and your account.",
    keywords: "theme dark light system mode palette appearance interface sidebar pages scroll input enter keyboard queue interrupt newline account sign out profile",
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

const MODE_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

function PalettePreview({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      aria-hidden="true"
      className={cn("relative block aspect-[3/2] w-full overflow-hidden bg-(--p-sidebar)", className)}
      {...props}
    >
      <span className="absolute top-[11%] left-[6%] h-[7%] w-[11%] rounded-full bg-(--p-border)" />
      <span className="absolute top-[11%] right-0 bottom-0 left-[24%] rounded-tl-md border-t border-l border-(--p-border) bg-(--p-panel)">
        <span className="absolute top-[16%] left-[10%] h-[5%] w-[46%] rounded-full bg-(--p-fg) opacity-70" />
        <span className="absolute top-[29%] left-[10%] h-[5%] w-[30%] rounded-full bg-(--p-muted) opacity-70" />
        <span className="absolute right-[8%] bottom-[14%] left-[10%] h-[26%] rounded-md border border-(--p-border) bg-(--p-bg)">
          <span className="absolute top-1/2 right-[7%] size-1.5 -translate-y-1/2 rounded-full bg-(--p-primary)" />
        </span>
      </span>
    </span>
  );
}

function TileRadio({
  name,
  label,
  checked,
  onSelect,
  className,
  children,
}: {
  name: string;
  label: string;
  checked: boolean;
  onSelect: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={cn("group flex min-w-0 cursor-pointer flex-col items-center gap-1.5", className)}>
      <input type="radio" name={name} checked={checked} onChange={onSelect} className="peer sr-only" />
      <span className="relative block w-full overflow-hidden rounded-md border border-border/80 transition-colors peer-not-checked:group-hover:border-foreground/30 peer-checked:border-primary peer-checked:ring-1 peer-checked:ring-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-foreground">
        {children}
      </span>
      <span className="max-w-full truncate text-xs text-muted-foreground peer-checked:text-foreground">{label}</span>
    </label>
  );
}

function GeneralSettings() {
  const { theme, setTheme } = useTheme();
  const palette = usePalette();
  const { user, signOut } = useAuth();
  const mode = theme ?? "dark";
  const displayName = [user?.firstName, user?.lastName].filter(Boolean).join(" ");

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection title="Appearance">
        <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium text-foreground">Mode</p>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              Follow your system, or keep Autopr light or dark on this device.
            </p>
          </div>
          <div role="radiogroup" aria-label="Mode" className="flex gap-2.5">
            {MODE_OPTIONS.map((option) => (
              <TileRadio
                key={option.value}
                name="mode"
                label={option.label}
                checked={mode === option.value}
                onSelect={() => setTheme(option.value)}
                className="w-16"
              >
                <PalettePreview className={option.value === "dark" ? "palette-dark" : "palette-light"} />
                {option.value === "system" ? (
                  <PalettePreview className="palette-dark absolute inset-0 [clip-path:inset(0_0_0_50%)]" />
                ) : null}
              </TileRadio>
            ))}
          </div>
        </div>
      </SettingsSection>

      <section aria-label="Theme" className="flex flex-col gap-2.5">
        <div>
          <h2 className="text-[13px] font-medium text-foreground">Theme</h2>
          <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
            Each theme has a light and a dark version that follows your mode.
          </p>
        </div>
        <div
          role="radiogroup"
          aria-label="Theme"
          className="grid grid-cols-3 gap-x-3 gap-y-4 rounded-lg border border-border/70 bg-card/40 p-4 sm:grid-cols-5"
        >
          {PALETTES.map((option) => (
            <TileRadio
              key={option.id}
              name="palette"
              label={option.label}
              checked={palette === option.id}
              onSelect={() => setPalette(option.id)}
            >
              <PalettePreview data-palette={option.id} />
            </TileRadio>
          ))}
        </div>
      </section>

      <InterfaceAndInputSettings />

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

const ENTER_BEHAVIOR_OPTIONS = [
  { value: "queue", label: "Queue" },
  { value: "interrupt", label: "Interrupt" },
  { value: "newline", label: "Newline" },
] as const satisfies readonly { value: EnterBehavior; label: string }[];

const SEND_BEHAVIOR_OPTIONS = [
  { value: "queue", label: "Queue" },
  { value: "interrupt", label: "Interrupt" },
] as const satisfies readonly { value: SendBehavior; label: string }[];

function BehaviorSelect<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        const option = options.find((item) => item.value === next);
        if (option) onChange(option.value);
      }}
    >
      <SelectTrigger size="sm" aria-label={label} className="h-8 w-32 border-border/80 bg-transparent text-[13px] dark:bg-transparent">
        <SelectValue>{options.find((item) => item.value === value)?.label}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function InterfaceAndInputSettings() {
  const { preferences, loaded, update } = useUserPreferences();
  const [error, setError] = useState<string>();
  const save = (patch: Partial<UserPreferences>) => {
    setError(undefined);
    update(patch).catch(() => setError("Could not save that setting. Try again."));
  };
  const toggleSidebarPage = (page: UserPreferences["sidebarPages"][number], shown: boolean) => {
    const others = preferences.sidebarPages.filter((item) => item !== page);
    save({ sidebarPages: orderedSidebarPages(shown ? [...others, page] : others) });
  };

  return (
    <>
      <SettingsSection title="Interface">
        <SettingsRow label="Sidebar pages" description="Choose which pages show in the sidebar.">
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={!loaded}
              aria-label="Edit sidebar pages"
              className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
            >
              <Pencil className="size-4" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              {SIDEBAR_PAGES.map((page) => {
                const { label, Icon } = SIDEBAR_PAGE_DISPLAY[page];
                return (
                  <DropdownMenuCheckboxItem
                    key={page}
                    checked={preferences.sidebarPages.includes(page)}
                    onCheckedChange={(checked) => toggleSidebarPage(page, checked)}
                    className="text-[13px]"
                  >
                    <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
                    {label}
                  </DropdownMenuCheckboxItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsRow>
        <SettingsRow label="Pages at top" description="List sidebar pages like Pull requests above your threads.">
          <Switch
            aria-label="Pages at top"
            checked={preferences.sidebarPagesAtTop}
            disabled={!loaded}
            onCheckedChange={(checked) => save({ sidebarPagesAtTop: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label="Scroll new messages to top"
          description="Keep your latest message at the top of the chat as the reply streams in below it."
        >
          <Switch
            aria-label="Scroll new messages to top"
            checked={preferences.scrollMessagesToTop}
            disabled={!loaded}
            onCheckedChange={(checked) => save({ scrollMessagesToTop: checked })}
          />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="Input">
        <SettingsRow
          label="Enter behavior"
          description="What pressing Enter does mid-run. Newline keeps ⌘/Ctrl+Enter and ⌥/Alt+Enter sending."
        >
          <BehaviorSelect
            label="Enter behavior"
            value={preferences.enterBehavior}
            options={ENTER_BEHAVIOR_OPTIONS}
            onChange={(enterBehavior) => save({ enterBehavior })}
          />
        </SettingsRow>
        <SettingsRow label="⌘/Ctrl+Enter behavior" description="What pressing ⌘/Ctrl+Enter does mid-run.">
          <BehaviorSelect
            label="⌘/Ctrl+Enter behavior"
            value={preferences.modEnterBehavior}
            options={SEND_BEHAVIOR_OPTIONS}
            onChange={(modEnterBehavior) => save({ modEnterBehavior })}
          />
        </SettingsRow>
        <SettingsRow label="⌥/Alt+Enter behavior" description="What pressing ⌥/Alt+Enter does mid-run.">
          <BehaviorSelect
            label="⌥/Alt+Enter behavior"
            value={preferences.altEnterBehavior}
            options={SEND_BEHAVIOR_OPTIONS}
            onChange={(altEnterBehavior) => save({ altEnterBehavior })}
          />
        </SettingsRow>
      </SettingsSection>

      {error ? (
        <p role="alert" className="-mt-5 text-xs text-destructive">{error}</p>
      ) : null}
    </>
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
