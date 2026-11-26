import { collectDemoRecordings, type DemoRecordingMetadata } from "@autopr/shared/agent-contract";
import { recordingDisplayTitle } from "@autopr/shared/assistant-message-metadata";
import { isRecord } from "@autopr/shared/is-record";
import { toLegacyToolPart } from "@autopr/shared/sandbox-tool-parts";
import type { UIMessage } from "ai";

import { toolHeader } from "./toolPresentation";

export type MessagePartView =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "file"; url: string; mediaType: string; filename?: string }
  | {
      kind: "recording";
      id: string;
      title: string;
      url?: string;
      durationSeconds?: number;
      status?: string;
    }
  | {
      kind: "tool";
      name: string;
      label: string;
      state?: string;
      summary?: string;
      path?: string;
      /** True until the tool reports a result. */
      streaming: boolean;
      explore: boolean;
      details?: string;
      failed: boolean;
    };

function contentFromOutput(output: unknown) {
  if (typeof output === "string") return output;
  if (isRecord(output) && typeof output.content === "string") return output.content;
  return undefined;
}

function readableToolDetails(input: unknown, output: unknown, errorText: unknown) {
  const sections: string[] = [];
  const stringify = (value: unknown) => {
    try {
      return JSON.stringify(value, (key, child) => {
        if (
          typeof child === "string"
          && (key === "data" || key === "base64" || child.length > 2_000)
        ) {
          return `${child.slice(0, 2_000)}${child.length > 2_000 ? "… [truncated]" : ""}`;
        }
        return child;
      }, 2);
    } catch {
      return String(value);
    }
  };
  if (input !== undefined) {
    sections.push(`### Input\n\n\`\`\`json\n${stringify(input)}\n\`\`\``);
  }
  if (output !== undefined) {
    const outputContent = contentFromOutput(output);
    sections.push(outputContent
      ? `### Output\n\n${outputContent}`
      : `### Output\n\n\`\`\`json\n${stringify(output)}\n\`\`\``);
  }
  if (typeof errorText === "string" && errorText.trim()) {
    sections.push(`### Error\n\n${errorText.trim()}`);
  }
  const value = sections.join("\n\n");
  return value ? value.slice(0, 12_000) : undefined;
}

type RecordingPart = Extract<MessagePartView, { kind: "recording" }>;

function recordingPart(recording: DemoRecordingMetadata): RecordingPart {
  return {
    kind: "recording",
    id: recording.id,
    title: recordingDisplayTitle(recording),
    url: recording.url,
    durationSeconds: recording.durationSeconds,
    status: recording.status,
  };
}

export function messageParts(parts: UIMessage["parts"]): MessagePartView[] {
  return parts.flatMap((part): MessagePartView[] => {
    const value: Record<string, unknown> & { type: string } = toLegacyToolPart(part);
    if (value.type === "text" && typeof value.text === "string" && value.text.trim()) {
      return [{ kind: "text", text: value.text }];
    }
    if (value.type === "reasoning" && typeof value.text === "string" && value.text.trim()) {
      return [{ kind: "reasoning", text: value.text }];
    }
    if (
      value.type === "file" &&
      typeof value.url === "string" &&
      typeof value.mediaType === "string"
    ) {
      return [{
        kind: "file",
        url: value.url,
        mediaType: value.mediaType,
        filename: typeof value.filename === "string" ? value.filename : undefined,
      }];
    }
    if (value.type === "dynamic-tool" || value.type.startsWith("tool-")) {
      const toolName = typeof value.toolName === "string" ? value.toolName : undefined;
      const errorText = typeof value.errorText === "string" ? value.errorText : undefined;
      const state = typeof value.state === "string" ? value.state : undefined;
      const failed = Boolean(errorText) || state === "output-error";
      const streaming = state === "input-streaming" || state === "input-available";
      const header = toolHeader({
        type: value.type,
        toolName,
        input: value.input,
        streaming,
        failed,
      });
      return [
        {
          kind: "tool",
          name: header.slug,
          label: header.label,
          state,
          summary: errorText ?? header.summary,
          path: header.path,
          streaming,
          explore: header.explore,
          details: readableToolDetails(value.input, value.output, errorText),
          failed,
        },
        ...collectDemoRecordings(value.output).map(recordingPart),
      ];
    }
    return [];
  });
}
