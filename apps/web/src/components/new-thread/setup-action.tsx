import { Wrench } from "@autopr/ui/components/icons";

import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";

export const SETUP_PROMPT = [
  "Set up this repository for Autopr.",
  "Create or update `.autopr/setup.sh` so a fresh checkout is ready to work in: install dependencies with the repository's own package manager and lockfile, keep it non-interactive and safe to run twice, and do not start long-running servers.",
  "Run the script once to confirm it succeeds.",
  "Finish with a short list of the commands that start the app and run its tests and checks.",
].join("\n\n");

export function SetupAction({ disabled, onStart }: { disabled: boolean; onStart: (prompt: string) => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onStart(SETUP_PROMPT)}
      title="Start a thread that writes .autopr/setup.sh and lists how to run the app"
      className={ghostPickerClassName}
    >
      <Wrench className="size-3.5 shrink-0" aria-hidden="true" />
      Set up
    </button>
  );
}
