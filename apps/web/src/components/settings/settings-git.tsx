import {
  DEFAULT_USER_PREFERENCES,
  MAX_GIT_INSTRUCTIONS_LENGTH,
  type BranchNaming,
  type CommitStyle,
  type UserPreferences,
} from "@autopr/backend/convex/lib/userPreferences";
import { Textarea } from "@autopr/ui/components/textarea";
import { RotateCcw } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { useUserPreferences } from "#/lib/user-preferences";

import { SettingsSection } from "./settings-section";
import { SettingsSelect } from "./settings-select";

const COMMIT_STYLE_OPTIONS = [
  { value: "repository", label: "Repository conventions" },
  { value: "conventional", label: "Conventional Commits" },
  { value: "custom", label: "Custom instructions" },
] as const satisfies readonly { value: CommitStyle; label: string }[];

const COMMIT_STYLE_DESCRIPTIONS: Record<CommitStyle, string> = {
  repository: "Match the repository's recent commit messages and its pull request template.",
  conventional: "Conventional Commit prefixes, with short pull request titles and descriptions.",
  custom: "Agents follow your instructions below for commit messages and pull requests.",
};

const BRANCH_NAMING_OPTIONS = [
  { value: "static", label: "Static prefix" },
  { value: "semantic", label: "Semantic prefix" },
  { value: "custom", label: "Custom instructions" },
] as const satisfies readonly { value: BranchNaming; label: string }[];

const BRANCH_NAMING_DESCRIPTIONS: Record<BranchNaming, string> = {
  static: "Every branch starts with autopr/, such as autopr/add-search or autopr/login-timeout.",
  semantic: "The model chooses a prefix that describes the work, such as feat/add-search, fix/login-timeout, or refactor/auth.",
  custom: "The model follows your instructions below.",
};

export function SettingsGit() {
  const { preferences, loaded, update } = useUserPreferences();
  const [error, setError] = useState<string>();
  const save = (patch: Partial<UserPreferences>) => {
    setError(undefined);
    update(patch).catch(() => setError("Could not save that setting. Try again."));
  };

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection title="Commits & pull requests">
        <GitSettingRow
          label="Commit and pull request writing"
          description={COMMIT_STYLE_DESCRIPTIONS[preferences.commitStyle]}
          resettable={preferences.commitStyle !== DEFAULT_USER_PREFERENCES.commitStyle}
          onReset={() => save({ commitStyle: DEFAULT_USER_PREFERENCES.commitStyle })}
        >
          <SettingsSelect
            label="Commit and pull request writing"
            value={preferences.commitStyle}
            options={COMMIT_STYLE_OPTIONS}
            disabled={!loaded}
            className="w-48"
            onChange={(commitStyle) => save({ commitStyle })}
          />
        </GitSettingRow>
        {preferences.commitStyle === "custom" ? (
          <InstructionsField
            label="Commit and pull request instructions"
            value={preferences.commitInstructions}
            placeholder="Start commit subjects with the ticket, such as ABC-123: fix login timeout. Keep pull request descriptions to three bullets."
            onSave={(commitInstructions) => save({ commitInstructions })}
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title="Branches">
        <GitSettingRow
          label="Worktree branch naming"
          description={(
            <>
              <span className="block">Choose how new thread branches are named from your first message.</span>
              <span className="mt-1.5 block">{BRANCH_NAMING_DESCRIPTIONS[preferences.branchNaming]}</span>
            </>
          )}
          resettable={preferences.branchNaming !== DEFAULT_USER_PREFERENCES.branchNaming}
          onReset={() => save({ branchNaming: DEFAULT_USER_PREFERENCES.branchNaming })}
        >
          <SettingsSelect
            label="Worktree branch naming"
            value={preferences.branchNaming}
            options={BRANCH_NAMING_OPTIONS}
            disabled={!loaded}
            className="w-44"
            onChange={(branchNaming) => save({ branchNaming })}
          />
        </GitSettingRow>
        {preferences.branchNaming === "custom" ? (
          <InstructionsField
            label="Branch naming instructions"
            value={preferences.branchInstructions}
            placeholder="Use the ticket and a short description, such as abc-123/login-timeout."
            onSave={(branchInstructions) => save({ branchInstructions })}
          />
        ) : null}
      </SettingsSection>

      {error ? <p role="alert" className="-mt-5 px-1 text-xs leading-5 text-destructive">{error}</p> : null}
    </div>
  );
}

function GitSettingRow({
  label,
  description,
  resettable,
  onReset,
  children,
}: {
  label: string;
  description: ReactNode;
  resettable: boolean;
  onReset: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <p className="text-[13px] font-medium text-foreground">{label}</p>
          {resettable ? (
            <button
              type="button"
              onClick={onReset}
              aria-label={`Reset ${label.toLowerCase()} to default`}
              title="Reset to default"
              className="inline-flex size-5 items-center justify-center rounded text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className="mt-0.5 text-xs leading-5 text-muted-foreground">{description}</div>
      </div>
      <div className="flex shrink-0 items-center">{children}</div>
    </div>
  );
}

function InstructionsField({
  label,
  value,
  placeholder,
  onSave,
}: {
  label: string;
  value: string;
  placeholder: string;
  onSave: (value: string) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [saved, setSaved] = useState(value);
  if (value !== saved) {
    setSaved(value);
    setDraft(value);
  }
  const commit = () => {
    if (draft.trim() !== value.trim()) onSave(draft);
  };

  return (
    <div className="flex flex-col gap-1.5 px-4 py-3">
      <label htmlFor={id} className="text-xs font-medium text-foreground/90">{label}</label>
      <Textarea
        id={id}
        value={draft}
        maxLength={MAX_GIT_INSTRUCTIONS_LENGTH}
        placeholder={placeholder}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        className="min-h-20 resize-y bg-transparent text-[13px] md:text-[13px]"
      />
      <p className="text-[11.5px] text-muted-foreground">
        Saved when you leave the field. Agents use these instructions for every project.
      </p>
    </div>
  );
}
