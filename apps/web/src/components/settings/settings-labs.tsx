import { Switch } from "@autopr/ui/components/switch";
import { AlertTriangle, Loader2 } from "lucide-react";
import type { WorkspaceUserSettings } from "./settings-workspace";

interface SettingsLabsProps {
  userSettings: WorkspaceUserSettings | undefined;
  saving: boolean;
  error?: string;
  onDemoRecordingExperimentEnabledChange: (enabled: boolean) => void | Promise<void>;
}

export function SettingsLabs({
  userSettings,
  saving,
  error,
  onDemoRecordingExperimentEnabledChange,
}: SettingsLabsProps) {
  const enabled = Boolean(userSettings?.demoRecordingExperimentEnabled);
  const disabled = userSettings === undefined || saving;

  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <label
          htmlFor="settings-demo-recording-experiment"
          className="flex cursor-pointer items-center gap-4 px-4 py-3 has-disabled:cursor-not-allowed"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium text-foreground">Demo recording</span>
            <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
              Show the Demo button in project and thread composers.
            </span>
          </span>
          {saving ? <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" /> : null}
          <Switch
            id="settings-demo-recording-experiment"
            checked={enabled}
            disabled={disabled}
            onCheckedChange={(checked) => void onDemoRecordingExperimentEnabledChange(checked)}
          />
        </label>
        <div className="flex gap-2 border-t border-border px-4 py-2.5 text-xs leading-5 text-[color:var(--cohere-coral)]">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <p>
            Demo recording is experimental and can fail when the browser preview or sandbox recording is unavailable.
          </p>
        </div>
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      ) : null}
    </div>
  );
}
