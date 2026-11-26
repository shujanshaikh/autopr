import { extractThreadDiffEntries, type ThreadDiffEntry } from "@autopr/shared/thread-diff";
import type { UIMessage } from "ai";

import type { ThreadDisplayMessage } from "./threadStreamState";
import { computeWordDiffRanges, toSegments, type DiffSegment } from "./wordDiff";

export type DiffLineType = "context" | "add" | "delete" | "meta" | "hunk";

export type DiffLine = {
  id: string;
  type: DiffLineType;
  oldLine: number | null;
  newLine: number | null;
  content: string;
};

export type ParsedDiffFile = {
  id: string;
  oldPath: string | null;
  newPath: string | null;
  lines: DiffLine[];
};

export type DiffEntry = ThreadDiffEntry;

function hunkStart(line: string) {
  const match = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  return match
    ? { oldLine: Number.parseInt(match[1] ?? "0", 10), newLine: Number.parseInt(match[2] ?? "0", 10) }
    : null;
}

function diffPath(line: string, prefix: "--- " | "+++ ") {
  if (!line.startsWith(prefix)) return undefined;
  const raw = line.slice(prefix.length).trim();
  return raw === "/dev/null" ? null : raw.replace(/^[ab]\//, "");
}

// Adapted to AutoPR's stored patches from the T3 Code mobile unified-diff model.
export function parseUnifiedDiff(diff: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let current: { oldPath: string | null; newPath: string | null; lines: DiffLine[] } | null = null;
  let oldLine: number | null = null;
  let newLine: number | null = null;

  const push = () => {
    if (!current) return;
    files.push({
      id: `${current.oldPath ?? "null"}:${current.newPath ?? "null"}:${files.length}`,
      ...current,
    });
  };

  for (const rawLine of diff.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")) {
    if (rawLine.startsWith("diff --git ")) {
      push();
      const match = rawLine.match(/^diff --git a\/(.+) b\/(.+)$/);
      current = { oldPath: match?.[1] ?? null, newPath: match?.[2] ?? null, lines: [] };
      oldLine = null;
      newLine = null;
      continue;
    }
    current ??= { oldPath: null, newPath: null, lines: [] };
    if (oldLine === null && newLine === null) {
      const oldPath = diffPath(rawLine, "--- ");
      if (oldPath !== undefined) {
        current.oldPath = oldPath;
        continue;
      }
      const newPath = diffPath(rawLine, "+++ ");
      if (newPath !== undefined) {
        current.newPath = newPath;
        continue;
      }
    }
    const hunk = hunkStart(rawLine);
    if (hunk) {
      oldLine = hunk.oldLine;
      newLine = hunk.newLine;
      current.lines.push({
        id: `${current.lines.length}:hunk`,
        type: "hunk",
        oldLine: null,
        newLine: null,
        content: rawLine,
      });
      continue;
    }
    if (oldLine === null || newLine === null) {
      if (rawLine) {
        current.lines.push({
          id: `${current.lines.length}:meta`,
          type: "meta",
          oldLine: null,
          newLine: null,
          content: rawLine,
        });
      }
      continue;
    }
    const marker = rawLine[0];
    const content = rawLine.slice(1);
    // "\ No newline at end of file" annotates the line before it.
    if (marker === "\\") continue;
    if (marker === "+") {
      current.lines.push({ id: `${current.lines.length}:add:${newLine}`, type: "add", oldLine: null, newLine, content });
      newLine += 1;
    } else if (marker === "-") {
      current.lines.push({ id: `${current.lines.length}:delete:${oldLine}`, type: "delete", oldLine, newLine: null, content });
      oldLine += 1;
    } else {
      current.lines.push({
        id: `${current.lines.length}:context:${oldLine}:${newLine}`,
        type: "context",
        oldLine,
        newLine,
        content: marker === " " ? content : rawLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }
  push();
  return files.filter((file) => file.lines.length > 0 || file.oldPath || file.newPath);
}

/**
 * Pairs each deletion with the addition that replaced it so a modified line can
 * be highlighted word by word. Only balanced runs are paired — an unbalanced
 * run is a genuine insertion or removal, not a rewrite.
 */
export function wordDiffSegments(lines: readonly DiffLine[]): Map<string, DiffSegment[]> {
  const segments = new Map<string, DiffSegment[]>();
  let index = 0;

  while (index < lines.length) {
    if (lines[index]?.type !== "delete") {
      index += 1;
      continue;
    }
    let deletionEnd = index;
    while (lines[deletionEnd]?.type === "delete") deletionEnd += 1;
    let additionEnd = deletionEnd;
    while (lines[additionEnd]?.type === "add") additionEnd += 1;

    const deletions = lines.slice(index, deletionEnd);
    const additions = lines.slice(deletionEnd, additionEnd);
    if (deletions.length === additions.length) {
      for (let offset = 0; offset < deletions.length; offset += 1) {
        const deletion = deletions[offset]!;
        const addition = additions[offset]!;
        const ranges = computeWordDiffRanges(deletion.content, addition.content);
        if (ranges.deletion.length > 0) {
          segments.set(deletion.id, toSegments(deletion.content, ranges.deletion));
        }
        if (ranges.addition.length > 0) {
          segments.set(addition.id, toSegments(addition.content, ranges.addition));
        }
      }
    }
    index = Math.max(additionEnd, index + 1);
  }

  return segments;
}

const TAB_STOP = "    ";
const NON_BREAKING_SPACE = "\u00A0";

/**
 * Renders indentation the terminal would show: tabs become four columns, and
 * leading spaces become non-breaking so wrapped rows keep their indent.
 */
export function visibleWhitespace(value: string, isLineStart: boolean) {
  const expanded = value.replace(/\t/g, TAB_STOP);
  return isLineStart
    ? expanded.replace(/^ +/, (leading) => leading.replaceAll(" ", NON_BREAKING_SPACE))
    : expanded;
}

/** Trailing text after a hunk marker — usually the enclosing function. */
export function hunkContext(content: string) {
  return content.replace(/^@@[^@]*@@\s?/, "").trim();
}

export function hunkRange(content: string) {
  return content.match(/^@@[^@]*@@/)?.[0] ?? content;
}

export function extractDiffEntries(
  messages: readonly Pick<ThreadDisplayMessage, "messageId" | "parts">[],
): DiffEntry[] {
  return extractThreadDiffEntries(messages.map((message) => ({
    id: message.messageId,
    // Convex stores parts untyped; they are the UIMessage parts the agent task wrote.
    parts: message.parts as UIMessage["parts"],
  })));
}
