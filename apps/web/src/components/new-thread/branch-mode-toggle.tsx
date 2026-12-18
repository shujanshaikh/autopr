import { GitBranch, GitBranchPlus } from "@autopr/ui/components/icons";

import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";

export function BranchModeToggle({
  branch,
  continueOnBranch,
  disabled,
  onChange,
}: {
  branch: string;
  continueOnBranch: boolean;
  disabled: boolean;
  onChange: (continueOnBranch: boolean) => void;
}) {
  const Icon = continueOnBranch ? GitBranch : GitBranchPlus;
  return (
    <button
      type="button"
      aria-pressed={continueOnBranch}
      disabled={disabled || !branch}
      onClick={() => onChange(!continueOnBranch)}
      title={continueOnBranch
        ? `The thread commits straight to ${branch}. Click to start on a new branch instead.`
        : `The thread starts on a new branch cut from ${branch}. Click to keep working on ${branch} instead.`}
      className={`${ghostPickerClassName} max-w-[12rem] aria-pressed:text-foreground`}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{continueOnBranch ? `On ${branch}` : "New branch"}</span>
    </button>
  );
}
