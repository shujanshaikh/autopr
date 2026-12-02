import { api } from "@autopr/backend/convex/_generated/api";
import { DEFAULT_PROJECT_SETTINGS, type ProjectSettings, storedModelSelection } from "@autopr/backend/convex/lib/projectSettings";
import { Button } from "@autopr/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@autopr/ui/components/dialog";
import { Switch } from "@autopr/ui/components/switch";
import type { ModelScore, RoleScorecard } from "@autopr/backend/convex/lib/modelScorecard";
import { useMutation, useQuery } from "convex/react";
import { Settings } from "lucide-react";
import { useState } from "react";

import { AgentModelPicker } from "#/components/agent-model-picker";
import { AgentReasoningPicker } from "#/components/agent-reasoning-picker";
import { SettingsRow, SettingsSection } from "#/components/settings/settings-section";
import {
  agentModelKey,
  selectAgentReasoningEffort,
  type AgentModelOption,
} from "@autopr/backend/convex/lib/agentModels";

export function ProjectAgentSettings({ projectId, repoFullName, settings, models, demoAvailable }: {
  projectId: string;
  repoFullName: string;
  settings?: ProjectSettings;
  models: readonly AgentModelOption[];
  demoAvailable: boolean;
}) {
  const [open, setOpen] = useState(false);
  const updateSettings = useMutation(api.projects.updateAgentSettings);
  const scorecards = useQuery(api.agentMetrics.scorecards, open ? {} : "skip");
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        <Settings className="size-3.5" aria-hidden="true" />
        Project settings
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent animated={false} className="flex max-h-[min(90svh,42rem)] flex-col gap-0 overflow-hidden rounded-xl bg-background p-0 sm:max-w-lg">
          <div className="shrink-0 px-5 pt-5 pr-12">
            <DialogTitle className="text-base font-medium tracking-tight text-foreground">Project settings</DialogTitle>
            <p className="mt-0.5 truncate font-mono text-[11.5px] text-muted-foreground">{repoFullName}</p>
            <DialogDescription className="mt-2 text-[13px]">
              Defaults for new threads. Existing threads keep their settings.
            </DialogDescription>
          </div>
          {open && <ProjectAgentSettingsForm
            settings={settings}
            models={models}
            scorecards={scorecards}
            demoAvailable={demoAvailable}
            onSave={async (next) => {
              await updateSettings({ projectId, settings: next });
              setOpen(false);
            }}
          />}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function ProjectAgentSettingsForm({ settings, models, scorecards, demoAvailable, onSave }: {
  settings?: ProjectSettings;
  models: readonly AgentModelOption[];
  scorecards?: { builder: RoleScorecard };
  demoAvailable: boolean;
  onSave: (settings: ProjectSettings | null) => Promise<void>;
}) {
  const [draft, setDraft] = useState(settings ?? DEFAULT_PROJECT_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function save(next: ProjectSettings | null) {
    setSaving(true);
    setError(undefined);
    try {
      await onSave(next);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save project settings.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => {
      event.preventDefault();
      void save({ ...draft, demoEnabled: draft.demoEnabled && demoAvailable });
    }}>
      <div className="minimal-scrollbar min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-5">
        <SettingsSection title="Model">
          <BuildingModelRows model={draft.model} models={models} disabled={saving}
            scorecard={scorecards?.builder}
            onChange={(model) => setDraft({ ...draft, model, autoModel: undefined })} />
        </SettingsSection>
        <SettingsSection title="Agent">
          <SettingToggle label="Subagents" description="Let the agent delegate work to additional agents."
            checked={draft.subAgentsEnabled} disabled={saving} onChange={(subAgentsEnabled) => setDraft({ ...draft, subAgentsEnabled })} />
          <SettingToggle label="Demo recording"
            description={demoAvailable ? "Record a demo of the agent's work." : "Enable demo recording in Settings → Labs first."}
            disabled={saving || !demoAvailable}
            checked={draft.demoEnabled && demoAvailable}
            onChange={(demoEnabled) => setDraft({ ...draft, demoEnabled })} />
        </SettingsSection>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border/70 px-5 py-3">
        <Button type="button" variant="ghost" size="sm" disabled={saving || !settings} onClick={() => void save(null)}>Reset defaults</Button>
        <Button type="submit" size="sm" disabled={saving}>{saving ? "Saving…" : "Save settings"}</Button>
      </div>
    </form>
  );
}

function SettingToggle({ label, description, checked, disabled, onChange }: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return <SettingsRow label={label} description={description}>
    <Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
  </SettingsRow>;
}

function BuildingModelRows({ model, models, disabled, scorecard, onChange }: {
  model: ProjectSettings["model"];
  models: readonly AgentModelOption[];
  disabled: boolean;
  scorecard?: RoleScorecard;
  onChange: (model: ProjectSettings["model"]) => void;
}) {
  const saved = storedModelSelection(model);
  const selectedKey = saved ? agentModelKey(saved) : "";
  const option = models.find((candidate) => candidate.key === selectedKey);
  const available = !model || Boolean(option);
  const efforts = option?.reasoningEfforts ?? [];
  return <>
    <div className="flex flex-col gap-3 px-4 py-3 sm:min-h-14 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-foreground">Building model</p>
        {!available
          ? <p role="status" className="mt-0.5 text-xs leading-5 text-[color:var(--cohere-coral)]">{model?.modelId} is unavailable. Add its harness key or choose another model. New threads will use an available model.</p>
          : !model && <p className="mt-0.5 text-xs leading-5 text-muted-foreground">Uses the default model of a harness you have a key for.</p>}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <AgentModelPicker models={models} value={selectedKey} disabled={disabled || models.length === 0}
          triggerClassName="rounded-md border border-border/80 text-[13px] font-medium"
          onValueChange={(key) => {
            const selected = models.find((option) => option.key === key);
            if (selected) onChange({
              provider: selected.provider,
              modelId: selected.modelId,
              reasoningEffort: selectAgentReasoningEffort(selected, saved?.reasoningEffort),
            });
          }} />
        {model && <button type="button" disabled={disabled} className="rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline disabled:opacity-50" onClick={() => onChange(undefined)}>Use app default</button>}
      </div>
    </div>
    {model && saved && efforts.length > 0 && <SettingsRow label="Reasoning">
      <AgentReasoningPicker efforts={efforts} value={selectAgentReasoningEffort(option, saved.reasoningEffort)} disabled={disabled}
        onValueChange={(reasoningEffort) => onChange({ ...model, provider: saved.provider, reasoningEffort })} />
    </SettingsRow>}
    {scorecard && scorecard.models.length > 0 && <ModelScorecard scorecard={scorecard} />}
  </>;
}

function formatSeconds(milliseconds: number) {
  return milliseconds >= 60_000 ? `${(milliseconds / 60_000).toFixed(1)}m` : `${Math.round(milliseconds / 1_000)}s`;
}

function formatTokens(tokens: number) {
  return tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1)}k` : `${Math.round(tokens)}`;
}

export function modelScoreSummary(score: ModelScore) {
  return [
    `${score.samples} ${score.samples === 1 ? "run" : "runs"}`,
    formatSeconds(score.medianDurationMs),
    score.tokensPerCall === undefined ? undefined : `${formatTokens(score.tokensPerCall)} tok/call`,
    score.readsPerEdit === undefined ? undefined : `${score.readsPerEdit.toFixed(1)} reads/edit`,
    score.fixLoops > 0 ? `${score.convergedFixLoops}/${score.fixLoops} fix loops green` : undefined,
  ].filter(Boolean).join(" · ");
}

function ModelScorecard({ scorecard }: { scorecard: RoleScorecard }) {
  const scoreKey = (score: { provider: string; modelId: string }) => `${score.provider}:${score.modelId}`;
  const recommendedKey = scorecard.recommended ? scoreKey(scorecard.recommended) : undefined;
  return <ul aria-label="Building model scorecard" className="space-y-0.5 px-4 py-3 font-mono text-[11px] text-muted-foreground">
    {scorecard.models.slice(0, 3).map((score) => {
      const key = scoreKey(score);
      return <li key={key} className="flex min-w-0 gap-2">
        <span className={key === recommendedKey ? "shrink-0 text-foreground" : "shrink-0"}>{score.modelId}</span>
        <span className="min-w-0 truncate">{modelScoreSummary(score)}</span>
      </li>;
    })}
  </ul>;
}
