export const CREW_TOOL_NAMES = [
  "crew_list",
  "crew_start",
  "crew_message",
  "crew_read",
  "crew_add",
  "crew_release",
  "crew_open_pr",
] as const;

export type CrewToolName = (typeof CREW_TOOL_NAMES)[number];

export const AGENT_TOOL_NAMES = [
  "run",
  "read_file",
  "write_file",
  "edit_file",
  "apply_patch",
  "start_process",
  "process_logs",
  "stop_process",
  "sub-agent",
  ...CREW_TOOL_NAMES,
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];
