import { api } from "@autopr/backend/convex/_generated/api";
import { formatRunCost, modelCostTotals, threadModelCost } from "@autopr/shared/assistant-message-metadata";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { useQuery } from "convex/react";

export function ThreadCost({ threadId, since }: { threadId: string; since: number }) {
  const latestTurn = useQuery(api.messages.listLatestTurn, { threadId });
  const earlierTurns = useQuery(api.messages.earlierTurnsCost, latestTurn ? { threadId, since } : "skip");
  const cost = latestTurn && earlierTurns ? threadModelCost(earlierTurns, modelCostTotals(latestTurn.filter((message) => message.createdAt >= since))) : undefined;
  if (!cost) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="hidden h-8 shrink-0 items-center px-2 text-[13px] tabular-nums text-muted-foreground sm:inline-flex" />
        }
      >
        {formatRunCost(cost.total)}
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8}>
        Model cost of this thread at API prices
        {cost.unpricedTurns > 0 ? `, without ${cost.unpricedTurns} ${cost.unpricedTurns === 1 ? "turn" : "turns"} that had no price` : null}
      </TooltipContent>
    </Tooltip>
  );
}
