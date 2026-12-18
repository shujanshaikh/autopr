import { formatTokens, latestContextUsage } from "@autopr/shared/assistant-message-metadata";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import type { UIMessage } from "ai";
import { useMemo } from "react";

import { formatPlanReset, PlanMeter, usePlanWindows } from "#/components/plan-limits";
import { CODEX_USAGE_URL } from "#/lib/chatgpt-usage";

const usageClassName =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] px-2 text-[12.5px] tabular-nums text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45";

const RING_LENGTH = 2 * Math.PI * 6;

export function ComposerPlanUsage() {
  const { data: windows, isError } = usePlanWindows();
  if (isError || !windows?.length) return null;
  const left = Math.min(...windows.map(({ remaining }) => remaining));
  const label = `${Math.floor(left)}%`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<a href={CODEX_USAGE_URL} target="_blank" rel="noreferrer" aria-label={`${label} of your ChatGPT plan left. Manage usage.`} className={`${usageClassName} leading-[17px]`} />}
      >
        <span className="hidden @lg/composer:block"><PlanMeter remaining={left} /></span>
        <span>{label}<span className="hidden @lg/composer:inline"> left</span></span>
      </TooltipTrigger>
      <TooltipContent sideOffset={8} className="block">
        <p className="mb-1 text-muted-foreground">ChatGPT plan</p>
        <dl className="grid grid-cols-[auto_auto_auto] gap-x-3 gap-y-0.5 tabular-nums">
          {windows.map(({ label: name, remaining, resetAt }) => (
            <div key={name} className="contents">
              <dt>{name}</dt>
              <dd>{Math.floor(remaining)}% left</dd>
              <dd className="text-muted-foreground">{resetAt ? formatPlanReset(resetAt) : null}</dd>
            </div>
          ))}
        </dl>
      </TooltipContent>
    </Tooltip>
  );
}

export function ComposerContextUsage({ messages }: { messages: UIMessage[] }) {
  const context = useMemo(() => latestContextUsage(messages), [messages]);
  if (!context) return null;
  const { tokens, limit } = context;
  const used = limit ? Math.min(1, tokens / limit) : undefined;
  return (
    <Tooltip>
      <TooltipTrigger type="button" className={`${usageClassName} ml-auto cursor-default`}>
        {used === undefined ? null : (
          <svg viewBox="0 0 16 16" className="size-3.5 -rotate-90" fill="none" strokeWidth="1.5" aria-hidden="true">
            <circle cx="8" cy="8" r="6" className="stroke-foreground/20" />
            <circle cx="8" cy="8" r="6" className="stroke-current" strokeDasharray={`${used * RING_LENGTH} ${RING_LENGTH}`} />
          </svg>
        )}
        <span><span className="font-medium text-foreground/90">{formatTokens(tokens)}</span><span className="sr-only @lg/composer:not-sr-only"> tokens</span></span>
      </TooltipTrigger>
      <TooltipContent side="top" align="end" sideOffset={8} className="block">
        {used === undefined || !limit ? <p>Tokens in this conversation’s context</p> : (
          <>
            <p>{Math.round(used * 100)}% of context used</p>
            <p className="text-muted-foreground">Older messages are summarized at {formatTokens(limit)} tokens</p>
          </>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
