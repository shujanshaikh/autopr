# ADR 0009: Model Run Metrics and Scorecards

**Status:** Accepted

## Context

Planning and building use separate models (ADR 0003 §6). Picking those models by reputation ignores how they behave on the user's own repositories. The runtime already measures every turn for usage metadata, but that data lived only inside message metadata and could not be compared across models.

## Decisions

### 1. One row per role run, written through the grant
- Each task turn records one `agentRunMetrics` row per role that ran: `planner`, `builder`, and `subAgent` (all sub-agent calls of the turn combined). A row holds provider, model, effort, duration, model calls, input/output tokens, `read_file` calls, `write_file`/`edit_file` calls, tool errors, and the failing PR and head when the builder turn was a CI-fix turn (`apps/web/src/lib/agent-usage.ts` `createAgentRunMetrics`).
- Rows travel with the final assistant patch (`messages.patchAssistantFromAgent`, typed `metrics` argument) and are inserted by `patchAssistantInternal` only on the persistence-grant path, once per assistant message (`by_assistant_message`), so retries do not double count. No new HTTP route. The legacy Session transport records none.
- Builder duration starts after sandbox setup and planning. Time to first token is not recorded; it needs provider-specific instrumentation and is not an input to scoring.

### 2. Review-fix convergence from server-observed CI
- A builder turn is a CI-fix turn when it starts while the thread's open pull request has failing checks (`pullRequestCi.checks.failed > 0`). This covers the "Fix CI" and "Fix in thread" actions and any other turn started against red CI, without trusting a client flag. Review-comment loops are not counted yet because no turn receives review feedback today.
- The thread keeps its last finished CI result in `pullRequestCiOutcome` (PR number, head, green, observed time). It is written only when no check is pending and the summary is not truncated, and only by the live checks poll (`/api/project/$projectId/pulls?view=checks` → `threads.recordPullRequestCiOutcome`, matched to the thread's PR from `pullRequestNumber` or git status, and recorded only after GitHub confirms the polled head is the PR's current head). Git status refreshes never write it: they read checks before slower sandbox Git work and could replace a newer result with one for a superseded head.
- A CI-fix metric carries the failing PR number, head and the time the builder started. A fix loop converges for a model when the thread's outcome is green for that PR, on a different head than the one that failed, observed after the last fix turn started (a fix can go green before its turn is persisted), and the thread needed at most `MAX_CONVERGING_FIX_TURNS` (3) fix turns. Turns are counted per thread before grouping by model. Loops where more than one model made fix turns count for no model. Attribution only uses rows inside the scoring window, so a loop that straddles the window edge can look shorter or single-model; the window is large compared with a loop.

### 3. Pure, bounded scoring
- `scoreRole` (`packages/backend/convex/lib/modelScorecard.ts`) groups a role's rows by model. A model needs `MIN_SCORECARD_SAMPLES` (5) runs to be scored. Each component is relative to the best eligible model (best / value, lower is better): median latency, tokens per call, reads per edit, tool errors per call, plus the convergence rate once a model has at least 2 fix loops. Weights per role favour speed for planners and convergence for builders. With no eligible model there is no recommendation.
- `loadRoleScorecard` reads the user's latest `SCORECARD_WINDOW` (200) rows per role from `by_user_role_created` and at most one thread per CI-fix thread in that window. No query scans the table. Rows are kept for now; the window bounds every read.

### 4. Auto model selection
- `agentSettings.autoPlanningModel` makes each turn plan with the planner recommendation (`agentMetrics.recommendation`, start route, `resolvePlanningModelRequests`). If that model's grant cannot be minted, the route tries the configured planning model, then plans with the building model.
- `agentSettings.autoModel` makes the recommendation the default building model for new threads: `defaultBuildingModel` on the web new-thread page, kept only if connected (`selectAgentModel`), and `projectBuildingModel` in `threads.create`/`createFromPullRequest` when no model is given. The thread's model is then fixed like any other choice, because the composer always sends an explicit model per turn. Mobile has no Auto default yet: it cannot tell whether a recommended provider is still connected, and it has no settings UI for it.
- The project settings dialog shows a compact scorecard (runs, median time, tokens per call, reads per edit, converged fix loops) next to each picker, so Auto's choice is explainable.

## Consequences

- Model choice follows the user's own production data and stays off until enough runs exist.
- The table grows by up to three small rows per turn; reads stay bounded by the window.
