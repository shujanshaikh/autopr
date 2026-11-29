import type { EnterBehavior, UserPreferences } from "@autopr/backend/convex/lib/userPreferences";

export type ComposerKeyBehaviors = Pick<UserPreferences, "enterBehavior" | "modEnterBehavior" | "altEnterBehavior">;

type EnterKeyEvent = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "isComposing">;

export function composerEnterAction(
  event: EnterKeyEvent,
  behaviors: ComposerKeyBehaviors,
  runActive: boolean,
): EnterBehavior | undefined {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return undefined;
  const mod = event.metaKey || event.ctrlKey;
  if (mod && event.altKey) return "queue";
  if (!runActive) return mod ? "interrupt" : "queue";
  if (mod) return behaviors.modEnterBehavior;
  return event.altKey ? behaviors.altEnterBehavior : behaviors.enterBehavior;
}

const ENTER_LEADS = {
  queue: "Queue a follow-up",
  interrupt: "Interrupt with a follow-up",
  newline: "Write a follow-up",
} satisfies Record<EnterBehavior, string>;

export function midRunPlaceholder(behaviors: ComposerKeyBehaviors) {
  const shown = new Set<EnterBehavior>([behaviors.enterBehavior]);
  const hints: string[] = [];
  for (const [combo, behavior] of [
    ["Ctrl/⌘+Enter", behaviors.modEnterBehavior],
    ["Alt/⌥+Enter", behaviors.altEnterBehavior],
  ] as const) {
    if (shown.has(behavior)) continue;
    shown.add(behavior);
    hints.push(`${combo} to ${behavior}`);
  }
  return [ENTER_LEADS[behaviors.enterBehavior], ...hints].join(" · ");
}
