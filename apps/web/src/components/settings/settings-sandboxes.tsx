import type { api } from "@autopr/backend/convex/_generated/api";
import type { SandboxRetentionDays } from "@autopr/backend/convex/lib/userPreferences";
import type { FunctionReturnType } from "convex/server";
import { Loader } from "@autopr/ui/components/icons";
import { useState } from "react";

import { BoatLogo } from "#/components/icons/boat-logo";
import { SettingsRow, SettingsSection } from "#/components/settings/settings-section";
import { SettingsSelect } from "#/components/settings/settings-select";
import { useUserPreferences } from "#/lib/user-preferences";

export type BoatStatus = FunctionReturnType<typeof api.boatAccounts.status>;

const buttonClass =
  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 px-3 text-xs font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-60";

function accountDescription(status: BoatStatus) {
  if (status.connected) {
    const identity = status.email ?? status.login;
    return identity ? `${identity}. Boat bills you directly for these sandboxes.` : "Boat bills you directly for these sandboxes.";
  }
  if (status.revoked) return "Boat disconnected Autopr from your account. Connect it again to keep using sandboxes.";
  return "Threads run in sandboxes on your own Boat account. Connect it to start a thread.";
}

export function SandboxAccountSettings({
  status,
  busy,
  error,
  onDisconnect,
}: {
  status: BoatStatus | undefined;
  busy: boolean;
  error?: string;
  onDisconnect: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title="Boat account">
        <SettingsRow
          label="Your Boat account"
          description={status ? accountDescription(status) : undefined}
          icon={(
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[#263FA9] text-white">
              <BoatLogo className="size-[18px]" />
            </span>
          )}
        >
          {status === undefined ? null : status.connected ? (
            <button type="button" className={buttonClass} disabled={busy} onClick={onDisconnect}>
              {busy ? <Loader className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              Disconnect
            </button>
          ) : (
            <a href="/api/boat/connect" className={buttonClass}>
              {status.revoked ? "Connect again" : "Connect"}
            </a>
          )}
        </SettingsRow>
      </SettingsSection>
      {status?.connected ? (
        <p className="px-1 text-xs leading-5 text-muted-foreground">
          Disconnecting stops Autopr from reaching the sandboxes on your Boat account.
        </p>
      ) : null}
      {error ? <p role="alert" className="px-1 text-xs leading-5 text-destructive">{error}</p> : null}
    </div>
  );
}

const RETENTION_OPTIONS = [
  { value: 7, label: "7 days" },
  { value: 14, label: "14 days" },
  { value: 30, label: "30 days" },
] as const satisfies readonly { value: SandboxRetentionDays; label: string }[];

export function SandboxCleanupSettings() {
  const { preferences, loaded, update } = useUserPreferences();
  const [error, setError] = useState<string>();
  const save = (sandboxRetentionDays: SandboxRetentionDays) => {
    setError(undefined);
    update({ sandboxRetentionDays }).catch(() => setError("Could not save that setting. Try again."));
  };

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title="Cleanup">
        <SettingsRow
          label="Delete unused sandboxes after"
          description="Work that was never pushed is deleted with the sandbox. The thread stays."
        >
          <SettingsSelect
            label="Delete unused sandboxes after"
            value={preferences.sandboxRetentionDays}
            options={RETENTION_OPTIONS}
            disabled={!loaded}
            onChange={save}
          />
        </SettingsRow>
      </SettingsSection>
      <p className="px-1 text-xs leading-5 text-muted-foreground">
        When a pull request merges, its sandbox is deleted right away unless it still has unpushed work. Your next message in the thread starts a new one.
      </p>
      {error ? <p role="alert" className="px-1 text-xs leading-5 text-destructive">{error}</p> : null}
    </div>
  );
}
