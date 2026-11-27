// What the agent writes into tool results and web/mobile read back.
import { Effect, Option, Predicate, Schema } from "effect";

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

/** An optional field that reads as absent when the stored value has the wrong type. */
const lenient = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema).pipe(Schema.catchDecoding(() => Effect.succeedNone));

/** A demo recording the computer tool stores in its output. Only `type` and `id` are required. */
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

/** Every recording found anywhere inside a tool output, once per id, in order. */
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
