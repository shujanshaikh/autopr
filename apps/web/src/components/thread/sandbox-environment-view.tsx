import { ENV_NAME_PATTERN, MAX_ENV_IMPORT_COUNT } from "@autopr/backend/convex/lib/sandboxEnvironment";
import { api } from "@autopr/backend/convex/_generated/api";
import { Button } from "@autopr/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@autopr/ui/components/dialog";
import { Input } from "@autopr/ui/components/input";
import { useAction, useQuery } from "convex/react";
import { Eye, EyeOff, KeyRound, Plus, Trash2, X } from "lucide-react";
import { useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type ReactNode } from "react";

import { hasEnvAssignmentLine, validateEnvImport } from "@autopr/shared/env-file";

type DraftEnvironmentVariable = {
  id: string;
  envName: string;
  value: string;
};

const ENVIRONMENT_DESCRIPTION = "Encrypted at rest and loaded into every thread's machine before its next turn. The agent sees only the names. Paste a .env file into any field to add many at once.";
const THREAD_DESCRIPTION = "Only this thread's machine gets these, and they override project variables with the same name. They are write-only: replace a value to change it.";

type Scope = "project" | "thread";

const inputClassName = "h-8 border-border bg-transparent font-mono text-xs dark:bg-transparent";
const updatedDateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

function emptyDraftVariable(id = "environment-variable-initial"): DraftEnvironmentVariable {
  return { id, envName: "", value: "" };
}

function actionError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function plural(count: number) {
  return `${count} ${count === 1 ? "variable" : "variables"}`;
}

function EnvironmentViewHeader({ threadId, scope, threadScope, onChooseScope }: { threadId?: string; scope: Scope; threadScope?: string; onChooseScope: (next: Scope) => void }) {
  return (
    <div className="border-b border-border px-5 pb-4 pt-5 sm:px-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold tracking-tight">Environment variables</h2>
        {threadId ? (
          <div role="radiogroup" aria-label="Variable scope" className="flex rounded-sm border border-border p-0.5 text-xs">
            {(["project", "thread"] as const).map((option) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={scope === option}
                onClick={() => onChooseScope(option)}
                className={`rounded-[3px] px-2.5 py-1 transition-colors ${scope === option ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                {option === "project" ? "Project" : "This thread"}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <p className="mt-3 text-xs leading-5 text-muted-foreground">{threadScope ? THREAD_DESCRIPTION : ENVIRONMENT_DESCRIPTION}</p>
    </div>
  );
}

type SavedVariableRowProps = {
  variable: { envName: string; updatedAt: number };
  threadScope?: string;
  overridesProject: boolean;
  value?: string;
  removing: boolean;
  confirming: boolean;
  revealing: boolean;
  onRemove: (name: string) => void;
  onConfirmRemove: (name: string | undefined) => void;
  onToggleReveal: (name: string) => void;
  onReplace: (name: string) => void;
};

function SavedVariableActions({ variable, threadScope, value, removing, confirming, revealing, onRemove, onConfirmRemove, onToggleReveal, onReplace }: Omit<SavedVariableRowProps, "overridesProject">) {
  if (confirming) {
    return (
      <>
        <Button type="button" variant="destructive" size="sm" disabled={removing} onClick={() => onRemove(variable.envName)} className="h-7 px-2.5 text-xs">
          {removing ? "Deleting…" : "Delete"}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={removing} onClick={() => onConfirmRemove(undefined)} className="h-7 px-2 text-xs text-muted-foreground">
          Cancel
        </Button>
      </>
    );
  }
  return (
    <>
      {threadScope ? null : (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={revealing}
          onClick={() => onToggleReveal(variable.envName)}
          className="size-7 text-muted-foreground"
          aria-label={value !== undefined ? `Hide ${variable.envName}` : `Reveal ${variable.envName}`}
        >
          {value !== undefined ? <EyeOff className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
        </Button>
      )}
      <Button type="button" variant="ghost" size="sm" onClick={() => onReplace(variable.envName)} className="h-7 px-2 text-xs text-muted-foreground">
        Replace
      </Button>
      <Button type="button" variant="ghost" size="icon" onClick={() => onConfirmRemove(variable.envName)} className="size-7 text-muted-foreground hover:text-destructive" aria-label={`Delete ${variable.envName}`}>
        <Trash2 className="size-3.5" aria-hidden="true" />
      </Button>
    </>
  );
}

function SavedVariableRow({ overridesProject, ...props }: SavedVariableRowProps) {
  const { variable, value } = props;
  const updated = `Updated ${updatedDateFormat.format(variable.updatedAt)}`;
  return (
    <div className="flex min-h-14 items-center justify-between gap-3 py-2.5">
      <div className="min-w-0">
        <p className="truncate font-mono text-xs font-medium">{variable.envName}</p>
        {value !== undefined ? (
          <p className="mt-0.5 truncate font-mono text-[11px] text-foreground/80 select-all">{value}</p>
        ) : (
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {overridesProject ? `${updated} · overrides the project value` : updated}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <SavedVariableActions {...props} />
      </div>
    </div>
  );
}

type DraftVariableRowProps = {
  variable: DraftEnvironmentVariable;
  index: number;
  valueVisible: boolean;
  onChange: (id: string, field: "envName" | "value", value: string) => void;
  onPaste: (event: ClipboardEvent<HTMLInputElement>) => void;
  onToggleVisible: (id: string) => void;
  onRemove: (id: string) => void;
};

function DraftVariableRow({ variable, index, valueVisible, onChange, onPaste, onToggleVisible, onRemove }: DraftVariableRowProps) {
  const name = variable.envName || `variable ${index + 1}`;
  return (
    <div className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)_1.75rem] items-center gap-2">
      <Input
        aria-label={`Name of ${name}`}
        data-environment-field="envName"
        value={variable.envName}
        onChange={(event) => onChange(variable.id, "envName", event.target.value)}
        onPaste={onPaste}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        placeholder={index === 0 ? "DATABASE_URL" : "NAME"}
        className={inputClassName}
      />
      <div className="relative">
        <Input
          aria-label={`Value of ${name}`}
          data-environment-field="value"
          type={valueVisible ? "text" : "password"}
          value={variable.value}
          onChange={(event) => onChange(variable.id, "value", event.target.value)}
          onPaste={onPaste}
          autoComplete="new-password"
          spellCheck={false}
          placeholder="Value"
          className={`${inputClassName} pr-8`}
        />
        <button
          type="button"
          onClick={() => onToggleVisible(variable.id)}
          className="absolute inset-y-0 right-0 grid w-8 place-items-center text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          aria-label={valueVisible ? `Hide value of ${name}` : `Show value of ${name}`}
        >
          {valueVisible ? <EyeOff className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
        </button>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => onRemove(variable.id)}
        className="size-7 text-muted-foreground hover:text-foreground"
        aria-label={`Remove ${name}`}
      >
        <X className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}

function SavedVariablesPlaceholder({ loading, threadScope }: { loading: boolean; threadScope?: string }) {
  if (loading) return <p className="py-4 text-xs text-muted-foreground">Loading variables…</p>;
  return <p className="py-4 text-xs text-muted-foreground">{threadScope ? "No thread variables. This thread uses the project's." : "No variables yet."}</p>;
}

function DraftFormMessages({ error, notice }: { error?: string; notice?: string }) {
  return (
    <>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      {notice ? <p role="status" className="text-xs text-muted-foreground">{notice}</p> : null}
    </>
  );
}

function DraftFormActions({ saving, draftCount, onAddRow }: { saving: boolean; draftCount: number; onAddRow: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-4 sm:px-6">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={onAddRow}
        disabled={saving || draftCount >= MAX_ENV_IMPORT_COUNT}
        className="px-2 text-muted-foreground"
      >
        <Plus className="size-3.5" aria-hidden="true" />
        Add row
      </Button>
      <Button type="submit" size="sm" disabled={saving} className="px-4 font-medium">
        {saving ? "Saving…" : "Save variables"}
      </Button>
    </div>
  );
}

export function SandboxEnvironmentView({ projectId, threadId, header }: { projectId: string; threadId?: string; header?: ReactNode }) {
  const project = useQuery(api.projects.get, { projectId });
  const thread = useQuery(api.threads.get, threadId ? { threadId } : "skip");
  const importEnvironmentVariables = useAction(api.projectActions.importSandboxEnvironmentVariables);
  const removeEnvironmentVariable = useAction(api.projectActions.removeSandboxEnvironmentVariable);
  const revealEnvironmentVariable = useAction(api.projectActions.revealSandboxEnvironmentVariable);
  const [scope, setScope] = useState<Scope>("project");
  const threadScope = scope === "thread" && threadId ? threadId : undefined;
  const scopeOwner = threadScope ? thread : project;
  const projectNames = useMemo(
    () => new Set((project?.sandboxEnvironmentVariables ?? []).map((variable) => variable.envName)),
    [project?.sandboxEnvironmentVariables],
  );
  const variables = useMemo(
    () => [...(scopeOwner?.sandboxEnvironmentVariables ?? [])].sort((left, right) => left.envName.localeCompare(right.envName)),
    [scopeOwner?.sandboxEnvironmentVariables],
  );
  const [revealed, setRevealed] = useState<{ name: string; value: string }>();
  const revealRequest = useRef(0);
  const hideRevealed = () => {
    revealRequest.current += 1;
    setRevealed(undefined);
    setRevealingName(undefined);
  };
  const [revealingName, setRevealingName] = useState<string>();
  const [draftVariables, setDraftVariables] = useState<DraftEnvironmentVariable[]>(() => [emptyDraftVariable()]);
  const [visibleValueIds, setVisibleValueIds] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [removingName, setRemovingName] = useState<string>();
  const [confirmRemoveName, setConfirmRemoveName] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const updateDraftVariable = (id: string, field: "envName" | "value", value: string) => {
    setDraftVariables((current) => current.map((variable) => (
      variable.id === id ? { ...variable, [field]: value } : variable
    )));
    setError(undefined);
  };

  const addDraftVariable = () => {
    if (draftVariables.length >= MAX_ENV_IMPORT_COUNT) return;
    setDraftVariables((current) => [
      ...current,
      emptyDraftVariable(`environment-variable-${Date.now()}-${current.length}`),
    ]);
  };

  const removeDraftVariable = (id: string) => {
    setDraftVariables((current) => current.length === 1
      ? [emptyDraftVariable()]
      : current.filter((variable) => variable.id !== id));
    setVisibleValueIds((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };

  const replaceDraftsFromEnv = (pastedText: string) => {
    const parsed = validateEnvImport(pastedText, MAX_ENV_IMPORT_COUNT);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }

    setDraftVariables(parsed.entries.map((entry, index) => ({
      id: `pasted-environment-variable-${index}-${entry.envName}`,
      envName: entry.envName,
      value: entry.value,
    })));
    setVisibleValueIds(new Set());
    setError(undefined);
    setNotice(`${plural(parsed.entries.length)} detected${parsed.duplicateNote}. Review them, then save.`);
  };

  const handleEnvPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pastedText = event.clipboardData.getData("text");
    const isMultiline = /[\r\n]/.test(pastedText);
    const isValueField = event.currentTarget.dataset.environmentField === "value";
    if (!hasEnvAssignmentLine(pastedText) || (isValueField && !isMultiline)) return;
    event.preventDefault();
    replaceDraftsFromEnv(pastedText);
  };

  const beginReplace = (envName: string) => {
    setDraftVariables([{ id: `replacing-environment-variable-${envName}`, envName, value: "" }]);
    setVisibleValueIds(new Set());
    setNotice(`Enter a new value for ${envName}, then save.`);
    setError(undefined);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const entries = draftVariables.reduce<Array<{ envName: string; value: string }>>((result, variable) => {
      const entry = { envName: variable.envName.trim(), value: variable.value };
      if (entry.envName || entry.value) result.push(entry);
      return result;
    }, []);

    if (entries.length === 0) {
      setError("Add a variable or paste a .env file first.");
      return;
    }
    if (entries.some((entry) => !ENV_NAME_PATTERN.test(entry.envName))) {
      setError("Variable names must start with a letter or underscore and contain only letters, numbers, and underscores.");
      return;
    }
    if (entries.some((entry) => !entry.value)) {
      setError("Every variable needs a value.");
      return;
    }
    if (new Set(entries.map((entry) => entry.envName)).size !== entries.length) {
      setError("Each variable name can appear only once.");
      return;
    }

    setSaving(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await importEnvironmentVariables({ projectId, threadId: threadScope, entries });
      setDraftVariables([emptyDraftVariable()]);
      setVisibleValueIds(new Set());
      hideRevealed();
      setNotice(`${plural(result.importedCount)} saved. They load on the next turn or terminal; processes already running keep their old environment.`);
    } catch (saveError) {
      setError(actionError(saveError, "Could not save the environment variables."));
    } finally {
      setSaving(false);
    }
  };

  const toggleReveal = async (name: string) => {
    const wasShown = revealed?.name === name;
    hideRevealed();
    if (wasShown) return;
    const request = revealRequest.current;
    setRevealingName(name);
    setError(undefined);
    try {
      const value = await revealEnvironmentVariable({ projectId, envName: name });
      if (request === revealRequest.current) setRevealed({ name, value });
    } catch (revealError) {
      if (request === revealRequest.current) setError(actionError(revealError, "Could not reveal the value."));
    } finally {
      if (request === revealRequest.current) setRevealingName(undefined);
    }
  };

  const chooseScope = (next: Scope) => {
    setScope(next);
    hideRevealed();
    setConfirmRemoveName(undefined);
    setDraftVariables([emptyDraftVariable()]);
    setError(undefined);
    setNotice(undefined);
  };

  const toggleValueVisible = (id: string) => {
    setVisibleValueIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRemove = async (name: string) => {
    setRemovingName(name);
    setError(undefined);
    setNotice(undefined);
    try {
      await removeEnvironmentVariable({ projectId, threadId: threadScope, envName: name });
      setConfirmRemoveName(undefined);
      hideRevealed();
      setNotice(`${name} was deleted.`);
    } catch (removeError) {
      setError(actionError(removeError, "Could not delete the variable."));
    } finally {
      setRemovingName(undefined);
    }
  };

  return (
    <div className="minimal-scrollbar flex min-h-0 flex-1 flex-col overflow-auto">
      {header ?? <EnvironmentViewHeader threadId={threadId} scope={scope} threadScope={threadScope} onChooseScope={chooseScope} />}

      <section aria-label="Saved variables" className="divide-y divide-border px-5 sm:px-6">
        {scopeOwner === undefined || variables.length === 0 ? (
          <SavedVariablesPlaceholder loading={scopeOwner === undefined} threadScope={threadScope} />
        ) : variables.map((variable) => (
          <SavedVariableRow
            key={variable.envName}
            variable={variable}
            threadScope={threadScope}
            overridesProject={Boolean(threadScope) && projectNames.has(variable.envName)}
            value={!threadScope && revealed?.name === variable.envName ? revealed.value : undefined}
            removing={removingName === variable.envName}
            confirming={confirmRemoveName === variable.envName}
            revealing={revealingName === variable.envName}
            onRemove={(name) => void handleRemove(name)}
            onConfirmRemove={setConfirmRemoveName}
            onToggleReveal={(name) => void toggleReveal(name)}
            onReplace={beginReplace}
          />
        ))}
      </section>

      <form onSubmit={handleSubmit} className="mt-auto border-t border-border">
        <fieldset disabled={saving} className="grid min-w-0 gap-2 px-5 py-4 sm:px-6">
          <legend className="sr-only">Add variables</legend>
          <div className="flex items-center justify-between pb-1 text-sm font-medium">
            Add variables
            <span className="font-mono text-[11px] font-normal tabular-nums text-muted-foreground">{draftVariables.length}/{MAX_ENV_IMPORT_COUNT}</span>
          </div>
          {draftVariables.map((variable, index) => (
            <DraftVariableRow
              key={variable.id}
              variable={variable}
              index={index}
              valueVisible={visibleValueIds.has(variable.id)}
              onChange={updateDraftVariable}
              onPaste={handleEnvPaste}
              onToggleVisible={toggleValueVisible}
              onRemove={removeDraftVariable}
            />
          ))}
          <DraftFormMessages error={error} notice={notice} />
        </fieldset>
        <DraftFormActions saving={saving} draftCount={draftVariables.length} onAddRow={addDraftVariable} />
      </form>
    </div>
  );
}

export function SandboxEnvironmentDialog({ projectId, repoFullName }: { projectId: string; repoFullName: string }) {
  const [open, setOpen] = useState(false);
  const project = useQuery(api.projects.get, { projectId });
  const count = project?.sandboxEnvironmentVariables?.length ?? 0;

  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        <KeyRound className="size-3.5" aria-hidden="true" />
        Environment
        {count > 0 ? <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{count}</span> : null}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent animated={false} className="flex max-h-[min(90svh,42rem)] flex-col gap-0 overflow-hidden rounded-xl bg-background p-0 sm:max-w-lg">
          {open ? (
            <SandboxEnvironmentView
              projectId={projectId}
              header={(
                <div className="border-b border-border px-5 pb-4 pt-5 pr-12 sm:px-6 sm:pr-12">
                  <DialogTitle className="text-base font-medium tracking-tight text-foreground">Environment variables</DialogTitle>
                  <p className="mt-0.5 truncate font-mono text-[11.5px] text-muted-foreground">{repoFullName}</p>
                  <DialogDescription className="mt-2 text-[13px]">{ENVIRONMENT_DESCRIPTION}</DialogDescription>
                </div>
              )}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
