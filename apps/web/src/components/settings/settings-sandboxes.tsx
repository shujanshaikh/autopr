import type { api } from "@autopr/backend/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

import { SettingsRow, SettingsSection } from "#/components/settings/settings-section";

export type BoatStatus = FunctionReturnType<typeof api.boatAccounts.status>;

const buttonClass =
  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 px-3 text-xs font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-60";

function InUse() {
  return <span className="rounded-md bg-foreground/[0.06] px-2 py-1 text-xs font-medium text-foreground/80">In use</span>;
}

function ownAccountDescription(status: BoatStatus): ReactNode {
  if (status.connected) {
    const identity = status.email ?? status.login;
    return identity ? `${identity}. Boat bills you directly for these sandboxes.` : "Boat bills you directly for these sandboxes.";
  }
  if (status.revoked) {
    return status.serverAvailable
      ? "Boat disconnected Autopr from your account. Connect it again, or switch back to Autopr's account."
      : "Boat disconnected Autopr from your account. Connect it again to keep using Boat sandboxes.";
  }
  return "Run sandboxes on your own Boat account. Boat bills you directly.";
}

export function SandboxAccountSettings({
  status,
  busy,
  error,
  onUseServer,
}: {
  status: BoatStatus | undefined;
  busy: boolean;
  error?: string;
  onUseServer: () => void;
}) {
  const own = status?.connected === true;
  const usingServer = status !== undefined && !own && !(status.revoked === true) && status.serverAvailable;

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title="Boat account">
        {status?.serverAvailable ? (
          <SettingsRow label="Autopr's Boat account" description="Sandboxes run on the Boat account this Autopr is set up with.">
            {usingServer ? <InUse /> : (
              <button type="button" className={buttonClass} disabled={busy} onClick={onUseServer}>
                {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                {own ? "Switch back" : "Use this"}
              </button>
            )}
          </SettingsRow>
        ) : null}
        <SettingsRow label="Your Boat account" description={status ? ownAccountDescription(status) : undefined}>
          {status === undefined ? null : own ? (
            <>
              <InUse />
              {status.serverAvailable ? null : (
                <button type="button" className={buttonClass} disabled={busy} onClick={onUseServer}>
                  {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  Disconnect
                </button>
              )}
            </>
          ) : (
            <a href="/api/boat/connect" className={buttonClass}>
              {status.revoked ? "Connect again" : "Connect"}
            </a>
          )}
        </SettingsRow>
      </SettingsSection>
      {own && status?.serverAvailable ? (
        <p className="px-1 text-xs leading-5 text-muted-foreground">
          Switching back keeps sandboxes already on your Boat account there; Autopr starts new ones on its account.
        </p>
      ) : null}
      {error ? <p role="alert" className="px-1 text-xs leading-5 text-destructive">{error}</p> : null}
    </div>
  );
}
