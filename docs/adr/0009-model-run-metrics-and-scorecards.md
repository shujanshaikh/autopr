# ADR 0009: Model Run Metrics and Scorecards

**Status:** Accepted

## Context

Planning and building use separate models (ADR 0003 §6). Picking those models by reputation ignores how they behave on the user's own repositories. The runtime already measures every turn for usage metadata, but that data lived only inside message metadata and could not be compared across models.

## Decisions

### 1. One row per role run, written through the grant
- Each task turn records one `agentRunMetrics` row per role that ran: `planner`, `builder`, and `subAgent` (all sub-agent calls of the turn combined). A row holds provider, model, effort, duration, model calls, input/output tokens, `read_file` calls, `write_file`/`edit_file` calls, tool errors, and whether the builder turn was a CI-fix turn (`apps/web/src/lib/agent-usage.ts` `createAgentRunMetrics`).
- Rows travel with the final assistant patch (`messages.patchAssistantFromAgent`, typed `metrics` argument) and are inserted by `patchAssistantInternal` only on the persistence-grant path, once per assistant message (`by_assistant_message`), so retries do not double count. No new HTTP route. The legacy Session transport records none.
- Builder duration starts after sandbox setup and planning. Time to first token is not recorded; it needs provider-specific instrumentation and is not an input to scoring.

### 2. Review-fix convergence from server-observed CI
- A builder turn is a CI-fix turn when it starts while the thread's open pull request has failing checks (`pullRequestCi.checks.failed > 0`). This covers the "Fix CI" and "Fix in thread" actions and any other turn started against red CI, without trusting a client flag. Review-comment loops are not counted yet because no turn receives review feedback today.
- A thread's fix loop converges for a model when the thread's latest stored PR checks (`threads.gitStatus.pullRequest.checks`) are all green and that model needed at most `MAX_CONVERGING_FIX_TURNS` (3) fix turns on the thread.

### 3. Pure, bounded scoring
- `scoreRole` (`packages/backend/convex/lib/modelScorecard.ts`) groups a role's rows by model. A model needs `MIN_SCORECARD_SAMPLES` (5) runs to be scored. Each component is relative to the best eligible model (best / value, lower is better): median latency, tokens per call, reads per edit, tool errors per call, plus the convergence rate once a model has at least 2 fix loops. Weights per role favour speed for planners and convergence for builders. With no eligible model there is no recommendation.
- `loadRoleScorecard` reads the user's latest `SCORECARD_WINDOW` (200) rows per role from `by_user_role_created` and at most one thread per CI-fix thread in that window. No query scans the table. Rows are kept for now; the window bounds every read.

### 4. Auto model selection
- `agentSettings.autoPlanningModel` makes each turn plan with the planner recommendation (start route, `resolvePlanningModelRequest`). It falls back to the configured planning model, then the building model, and the existing grant fallback covers a disconnected provider.
- `agentSettings.autoModel` makes the recommendation the default building model for new threads (`defaultBuildingModel` on web and mobile, `projectBuildingModel` in `threads.create`/`createFromPullRequest`). Web keeps it only if the model is connected (`selectAgentModel`). The thread's model is then fixed like any other choice, because the composer always sends an explicit model per turn.
- The project settings dialog shows a compact scorecard (runs, median time, tokens per call, reads per edit, converged fix loops) next to each picker, so Auto's choice is explainable.

## Consequences

- Model choice follows the user's own production data and stays off until enough runs exist.
- The table grows by up to three small rows per turn; reads stay bounded by the window.
