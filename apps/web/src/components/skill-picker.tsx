import { api } from "@autopr/backend/convex/_generated/api";
import type { Skill } from "@autopr/shared/skills";
import { cn } from "@autopr/ui/lib/utils";
import { useQuery } from "convex/react";
import { Book } from "@autopr/ui/components/icons";
import { useId, useLayoutEffect, useState, type KeyboardEvent, type RefObject, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";

const MAX_MATCHES = 8;
const TRIGGER = /(^|\s)([$/@])([A-Za-z0-9_.:-]*)$/;

export interface SkillTrigger {
  readonly trigger: "$" | "/" | "@";
  readonly query: string;
  readonly start: number;
}

export function skillTrigger(value: string, caret: number): SkillTrigger | undefined {
  const match = TRIGGER.exec(value.slice(0, caret));
  if (!match) return undefined;
  const query = match[3]!;
  return { trigger: match[2] as SkillTrigger["trigger"], query, start: caret - query.length - 1 };
}

export function insertSkillMention(value: string, trigger: SkillTrigger, name: string) {
  const end = trigger.start + 1 + trigger.query.length;
  const after = value.slice(end);
  const mention = `$${name}${after.startsWith(" ") ? "" : " "}`;
  return { value: `${value.slice(0, trigger.start)}${mention}${after}`, caret: trigger.start + mention.length + (after.startsWith(" ") ? 1 : 0) };
}

export function matchSkills(skills: ReadonlyArray<Skill>, query: string) {
  const needle = query.toLowerCase();
  return skills
    .filter((skill) => skill.name.toLowerCase().includes(needle))
    .sort((left, right) =>
      Number(right.name.toLowerCase().startsWith(needle)) - Number(left.name.toLowerCase().startsWith(needle))
      || left.name.localeCompare(right.name))
    .slice(0, MAX_MATCHES);
}

function skillPickerState({
  value,
  caret,
  skills,
  dismissed,
  highlight,
}: {
  value: string;
  caret: number | undefined;
  skills: ReadonlyArray<Skill> | undefined;
  dismissed: number | undefined;
  highlight: { key: string; index: number };
}) {
  const trigger = caret === undefined ? undefined : skillTrigger(value, caret);
  const matches = trigger && skills ? matchSkills(skills, trigger.query) : [];
  const emptyHint = trigger?.trigger === "$" && !trigger.query && skills?.length === 0;
  const open = Boolean(trigger) && trigger?.start !== dismissed && (matches.length > 0 || emptyHint);
  const key = trigger ? `${trigger.start}:${trigger.query}` : "";
  const active = highlight.key === key ? Math.min(highlight.index, Math.max(0, matches.length - 1)) : 0;
  return { trigger, matches, open, key, active };
}

export function useSkillPicker({
  projectId,
  value,
  onValueChange,
  textareaRef,
}: {
  projectId: string | undefined;
  value: string;
  onValueChange: (value: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const skills = useQuery(api.drive.skills, projectId ? { projectId } : "skip");
  const listId = useId();
  const [caret, setCaret] = useState<number>();
  const [dismissed, setDismissed] = useState<number>();
  const [highlight, setHighlight] = useState({ key: "", index: 0 });
  const { trigger, matches, open, key, active } = skillPickerState({ value, caret, skills, dismissed, highlight });
  if (!trigger && dismissed !== undefined) setDismissed(undefined);
  const [anchor, setAnchor] = useState<{ left: number; width: number; bottom: number }>();

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!open || !textarea) return;
    const rect = (textarea.closest(".autopr-chat-composer") ?? textarea).getBoundingClientRect();
    setAnchor({ left: rect.left, width: rect.width, bottom: window.innerHeight - rect.top + 8 });
  }, [open, key, textareaRef]);

  const select = (skill: Skill) => {
    if (!trigger) return;
    const next = insertSkillMention(value, trigger, skill.name);
    onValueChange(next.value);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const trackCaret = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const target = event.currentTarget;
    setCaret(target.selectionStart === target.selectionEnd ? target.selectionStart : undefined);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (matches.length === 0) return;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setHighlight({ key, index: (active + step + matches.length) % matches.length });
    } else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && matches[active]) {
      event.preventDefault();
      select(matches[active]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setDismissed(trigger?.start);
    }
  };

  const activeId = open && matches[active] ? `${listId}-${active}` : undefined;
  return {
    textareaProps: {
      onKeyDown,
      onSelect: trackCaret,
      onInput: trackCaret,
      onBlur: () => setCaret(undefined),
      "aria-autocomplete": "list" as const,
      "aria-expanded": open,
      "aria-controls": open ? listId : undefined,
      "aria-activedescendant": activeId,
    },
    menu: open && anchor ? createPortal(
      <div
        id={listId}
        role="listbox"
        aria-label="Skills"
        style={anchor}
        className="fixed z-50 max-h-72 overflow-y-auto rounded-[var(--radius-lg)] border border-border/80 bg-popover p-1 text-popover-foreground shadow-[0_8px_24px_rgb(0_0_0/0.18)]"
      >
        <p className="px-2 pb-1 pt-1.5 text-[11px] font-medium text-muted-foreground">Skills</p>
        {matches.length === 0 ? (
          <p className="px-2 pb-2 text-xs leading-5 text-muted-foreground">
            No skills yet. Add them in .agents/skills in the repository, or create one in Drive.
          </p>
        ) : matches.map((skill, index) => (
          <button
            key={`${skill.source}:${skill.name}`}
            id={`${listId}-${index}`}
            type="button"
            role="option"
            aria-selected={index === active}
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => index !== active && setHighlight({ key, index })}
            onClick={() => select(skill)}
            className={cn(
              "flex w-full items-start gap-2.5 rounded-[var(--radius-md)] px-2 py-1.5 text-left outline-none",
              index === active && "bg-foreground/[0.07]",
            )}
          >
            <Book className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-foreground">${skill.name}</span>
              {skill.description ? (
                <span className="block truncate text-xs text-muted-foreground">{skill.description}</span>
              ) : null}
            </span>
            <span className="mt-0.5 shrink-0 rounded px-1.5 py-px text-[10.5px] font-medium text-muted-foreground ring-1 ring-border/80">
              {skill.source === "repository" ? "Repo" : "Drive"}
            </span>
          </button>
        ))}
      </div>,
      document.body,
    ) : null,
  };
}
