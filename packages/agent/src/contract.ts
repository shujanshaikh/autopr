// What the agent writes and web/mobile read. Keep this module free of runtime
// dependencies so every client can import it.

/** Tools an agent can be given. Sandbox SDK names the first seven. */
export const AGENT_TOOL_NAMES = [
  "run",
  "read_file",
  "write_file",
  "edit_file",
  "start_process",
  "process_logs",
  "stop_process",
  "sub-agent",
  "computer",
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

/** Prefixes the text part of a computer tool result that carries its JSON details. */
export const COMPUTER_METADATA_PREFIX = "AUTOPR_COMPUTER_METADATA ";

/** Stored tool output names every recording this way, E2B ones included. */
export const DEMO_RECORDING_TYPE = "daytona_recording";

export interface DemoRecordingMetadata {
  type: typeof DEMO_RECORDING_TYPE;
  id: string;
  title?: string;
  fileName?: string;
  filePath?: string;
  status?: string;
  startTime?: string;
  endTime?: string;
  durationSeconds?: number;
  sizeBytes?: number;
  url?: string;
  contentType?: string;
}

export function isDemoRecordingMetadata(value: unknown): value is DemoRecordingMetadata {
  return typeof value === "object"
    && value !== null
    && "type" in value
    && value.type === DEMO_RECORDING_TYPE
    && "id" in value
    && typeof value.id === "string";
}
