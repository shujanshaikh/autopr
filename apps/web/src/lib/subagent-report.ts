import type { SubagentSummary } from "@autopr/backend/convex/lib/subagent";
import { subagentLabel } from "@autopr/shared/subagent";

import { clip } from "#/lib/pilot-report";

const MAX_REPORT_MESSAGE_CHARS = 3_000;

const PLACEMENTS = { shared: "on your machine", fresh: "on its own machine" } as const;

function subagentFacts(subagent: SubagentSummary) {
  const pullRequest = subagent.pullRequest;
  return [
    subagent.status,
    subagent.placement ? PLACEMENTS[subagent.placement] : undefined,
    subagent.branch ? `branch ${subagent.branch}${subagent.pushed ? "" : " (not pushed)"} from ${subagent.baseBranch ?? "the base branch"}` : undefined,
    pullRequest ? `PR #${pullRequest.number}${pullRequest.state ? ` ${pullRequest.state}` : ""}` : undefined,
    subagent.subagents > 0 ? `${subagent.subagents} subagents of its own` : undefined,
    subagent.model ? `model ${subagent.model}` : undefined,
    subagent.issue ? `last run failed: ${subagent.issue}` : undefined,
  ].filter(Boolean).join(" | ");
}

export function describeSubagent(subagent: SubagentSummary) {
  return `${subagentLabel(subagent.path)} "${subagent.title}" | ${subagentFacts(subagent)}`;
}

export function formatSubagents(subagents: ReadonlyArray<SubagentSummary>) {
  return subagents.length === 0
    ? "You have no subagents."
    : [`Your subagents (${subagents.length}):`, ...subagents.map((subagent) => `- ${describeSubagent(subagent)}`)].join("\n");
}

const MOVED_ON = "It has already started another turn. Its next report follows when that turn ends.";

export function subagentReportText(reports: ReadonlyArray<SubagentSummary & { lastMessage?: string; movedOn?: boolean }>) {
  const count = reports.length === 1 ? "1 subagent" : `${reports.length} subagents`;
  return [
    `Subagent report: ${count} finished a turn.`,
    ...reports.map((report) => [
      `**${subagentLabel(report.path)}: ${report.title}** (${subagentFacts(report)})`,
      report.lastMessage
        ? clip(report.lastMessage, MAX_REPORT_MESSAGE_CHARS, "use subagent_read with messages 1 for all of it")
        : report.movedOn ? undefined : "It ended its turn without a message.",
      report.movedOn ? MOVED_ON : undefined,
    ].filter(Boolean).join("\n\n")),
  ].join("\n\n---\n\n");
}
