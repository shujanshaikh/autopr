# ADR 0012: Subagents

**Status:** Accepted. Replaces the blocking `sub-agent` tool from ADR 0011, which ran a helper loop inside the parent's turn.

## Decisions

- Subagents follow Capy's model (https://docs.capy.ai/subagents): each one is a full thread with its own conversation, model and tools, started by a parent thread. A subagent is a `threads` row with a `subagent` field, so it reuses the turn machinery, the thread page and the panel tab instead of a second run system.
- Subagents are addressed by position (`Subagent 1`, `Subagent 1.2`), because the model reads and writes short labels more reliably than thread IDs. A parent names its own children relative to itself; Convex stores the full path.
- A subagent starts as a draft that does nothing. The parent (or the user, from the panel) can revise the prompt, and the parent chooses where it runs only when it starts it: `shared` runs on the parent's machine with read-only tools and sees uncommitted work; `fresh` gets its own machine and branch from the parent's base branch, or from a sibling's pushed branch to stack work. Capy leaves placement to the parent for the same reason: only the parent knows whether the work reads or writes.
- A subagent runs on its parent's model unless the parent names another, and the parent can name only a model the user has connected in Settings → Models (`apps/web/src/lib/connected-models-server.ts`). The parent reads that list on demand with `subagent_models` instead of from its system prompt, because the list runs to about 25 models and most turns never start a subagent. A model that is not connected is refused when the draft is made, with the connected models in the error, so the parent tells the user instead of starting a subagent that cannot run.
- Nesting stops at three levels and twelve children per thread (`packages/shared/src/subagent.ts`), and Pilots and side threads cannot start subagents, because each subagent spends the user's model and machine budget.
- Reports are state on the child (`subagent.reportAt`), as with crew reports in ADR 0010. A completed turn defers its report while descendants are busy or have unread reports. If the last busy descendant stops and no unread reports remain, the idle child releases its deferred report with the original completion time. The stopped turn never creates a report. Convex decides who to wake when a run ends (`subagentWakeTargets`), so a child created mid-turn still wakes its parent, and the Trigger.dev wake task (`autopr-subagent-wake`) is only a debounced hint. A parent that is working when a report lands picks it up when its own turn ends, unless the user stopped that turn.
- A report is a user message with `subagent` metadata. It does not count as the user speaking, and a thread stops taking reports after `MAX_SUBAGENT_REPORT_TURNS` in a row without the user or its parent, so two agents cannot keep each other awake forever.
- Interim progress never wakes the parent; the parent reads a subagent on demand (`subagent_read`, `subagent_diff`). Stopping the parent does not stop its subagents, and a stopped subagent is simply idle.
- A fresh subagent leaves its changes uncommitted; the parent reviews them with `subagent_diff` and ships them with `subagent_open_pr`, so every pull request still goes through one reviewer.
- Removing a thread removes its subagents and their machines.

## Rejected

- The blocking `sub-agent` tool: the parent's turn waited for the helper, write helpers ran on a throwaway fork whose patch was applied back, and nothing outlived the turn, so a subagent could not be messaged, reviewed or stacked.
- Choosing placement automatically from the prompt: it guesses wrong for work that both reads and writes, and Capy leaves it to the parent.
