import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { parsePatch } from "diff";

import { toLegacyToolPart } from "./sandbox-tool-parts";
import {
  isContentDetailsOutput,
  isToolDiffPayload,
  toolSlugFromPart,
  type ToolDiffPayload,
} from "./tool-parts";

export type ThreadDiffEntry = {
  id: string;
  messageId: string;
  partIndex: number;
  turn: number;
  tool: "edit" | "write";
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
  oldContent?: string | null;
  newContent?: string;
  diff: ToolDiffPayload;
};

function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;

  try {
    for (const parsedPatch of parsePatch(patch)) {
      for (const hunk of parsedPatch.hunks) {
        for (const line of hunk.lines) {
          if (line.startsWith("+")) additions += 1;
          else if (line.startsWith("-")) deletions += 1;
        }
      }
    }
  } catch {
    for (const line of patch.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
    }
  }

  return { additions, deletions };
}

function diffStatus(diff: ToolDiffPayload): ThreadDiffEntry["status"] {
  if (diff.status === "added" || diff.status === "deleted" || diff.status === "modified") {
    return diff.status;
  }
  if (diff.oldContent === null || diff.oldContent === "") return "added";
  if (diff.newContent === "") return "deleted";
  return "modified";
}

/** Every edit/write tool diff in a thread, in order, with per-file turn numbers. */
export function extractThreadDiffEntries(messages: readonly Pick<UIMessage, "id" | "parts">[]): ThreadDiffEntry[] {
  const entries: ThreadDiffEntry[] = [];
  const fileTurns = new Map<string, number>();

  for (const message of messages) {
    for (let index = 0; index < message.parts.length; index += 1) {
      const rawPart = message.parts[index];
      const part = rawPart ? toLegacyToolPart(rawPart) : undefined;
      if (!part || !isToolUIPart(part)) continue;

      const slug = toolSlugFromPart(
        part.type,
        part.type === "dynamic-tool" ? getToolName(part) : undefined,
      );
      if (slug !== "edit" && slug !== "write") continue;

      const output = "output" in part ? part.output : undefined;
      if (!isContentDetailsOutput(output) || !isToolDiffPayload(output.details.diff)) continue;

      const diff = output.details.diff;
      const patch = typeof diff.patch === "string" ? diff.patch : "";
      const file = typeof output.details.path === "string"
        ? output.details.path
        : diff.fileName ?? "Changed file";
      const { additions, deletions } = countPatchLines(patch);
      const turn = (fileTurns.get(file) ?? 0) + 1;
      fileTurns.set(file, turn);

      entries.push({
        id: `${message.id}:${index}`,
        messageId: message.id,
        partIndex: index,
        turn,
        tool: slug,
        file,
        patch,
        additions,
        deletions,
        status: diffStatus(diff),
        oldContent: diff.oldContent,
        newContent: diff.newContent,
        diff,
      });
    }
  }

  return entries;
}
