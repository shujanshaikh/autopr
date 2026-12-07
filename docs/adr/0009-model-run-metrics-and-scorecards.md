# ADR 0009: Model Run Metrics and Scorecards

**Status:** Accepted

## Decisions

- Metrics measure each model on the user's own repositories, because public reputation says nothing about how a model behaves there.
- Token counts come from the provider's own usage report for each model call. Rows from 2026-12-03 to 2026-12-07 have 0 tokens, because Boat's prompt API reported none, and they carry the provider ids `claude-code` and `codex` (`apps/web/src/lib/harness-metrics.ts`).
- A turn is a CI-fix turn when it starts while the thread's pull request has failed checks the server observed, so no client flag is trusted.
- Git status refreshes never write the CI outcome, because they read checks before slower sandbox work and would replace a newer result with one for a superseded head.
- A fix loop that straddles the scoring window edge can look shorter or single-model; the window is large compared with a loop, so this is accepted.
- Time to first token is not recorded, because it needs provider-specific instrumentation and does not feed scoring.
- Review-comment loops are not counted, because no turn receives review feedback.
- Rows with the `planner` role date from the removed planning pass.
