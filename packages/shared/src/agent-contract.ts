import { Effect, Option, Predicate, Schema } from "effect";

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
  "start_process",
  "process_logs",
  "stop_process",
  "sub-agent",
  "computer",
  ...CREW_TOOL_NAMES,
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

export const COMPUTER_METADATA_PREFIX = "AUTOPR_COMPUTER_METADATA ";

export const DEMO_RECORDING_TYPE = "demo_recording";

const lenient = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema).pipe(Schema.catchDecoding(() => Effect.succeedNone));

export const DemoRecordingMetadata = Schema.Struct({
  type: Schema.Literal(DEMO_RECORDING_TYPE),
  id: Schema.String,
  title: lenient(Schema.String),
  fileName: lenient(Schema.String),
  filePath: lenient(Schema.String),
  status: lenient(Schema.String),
  startTime: lenient(Schema.String),
  endTime: lenient(Schema.String),
  durationSeconds: lenient(Schema.Number),
  sizeBytes: lenient(Schema.Number),
  url: lenient(Schema.String),
  contentType: lenient(Schema.String),
});

export type DemoRecordingMetadata = typeof DemoRecordingMetadata.Type;

const decodeDemoRecording = Schema.decodeUnknownOption(DemoRecordingMetadata);

export function collectDemoRecordings(value: unknown): DemoRecordingMetadata[] {
  const recordings = new Map<string, DemoRecordingMetadata>();
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (Predicate.isObject(node)) {
      Option.match(decodeDemoRecording(node), {
        onNone: () => Object.values(node).forEach(visit),
        onSome: (recording) => {
          if (!recordings.has(recording.id)) recordings.set(recording.id, recording);
        },
      });
    }
  };
  visit(value);
  return [...recordings.values()];
}
