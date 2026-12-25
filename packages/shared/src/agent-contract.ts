export const CREW_TOOL_NAMES = [
  "crew_list",
  "crew_start",
  "crew_message",
  "crew_read",
  "crew_diff",
  "crew_stop",
  "crew_add",
  "crew_release",
  "crew_open_pr",
] as const;

export type CrewToolName = (typeof CREW_TOOL_NAMES)[number];

export const SUBAGENT_TOOL_NAMES = [
  "subagent_draft",
  "subagent_start",
  "subagent_message",
  "subagent_read",
  "subagent_list",
  "subagent_models",
  "subagent_stop",
  "subagent_diff",
  "subagent_open_pr",
] as const;

export type SubagentToolName = (typeof SUBAGENT_TOOL_NAMES)[number];

export function isSubagentTool(slug: string): slug is SubagentToolName {
  return SUBAGENT_TOOL_NAMES.some((name) => name === slug);
}

export const AGENT_TOOL_NAMES = [
  "read",
  "bash",
  "edit",
  "write",
  "apply_patch",
  "start_process",
  "process_logs",
  "stop_process",
  ...SUBAGENT_TOOL_NAMES,
  ...CREW_TOOL_NAMES,
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];
