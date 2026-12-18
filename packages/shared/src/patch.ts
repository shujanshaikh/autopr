export const PATCH_TOOL = "apply_patch";

export type PatchOperation =
  | { readonly type: "create_file"; readonly path: string; readonly diff: string }
  | { readonly type: "update_file"; readonly path: string; readonly diff: string }
  | { readonly type: "delete_file"; readonly path: string };

export interface PatchHunk {
  readonly oldText: string;
  readonly newText: string;
}

export class PatchError extends Error {
  override readonly name = "PatchError";
}

type Line = { readonly kind: " " | "+" | "-"; readonly text: string };

interface Section {
  readonly anchors: string[];
  endOfFile: boolean;
  readonly lines: Line[];
}

const ENVELOPE = /^\*\*\* (?:Begin Patch|End Patch|(?:Add|Update|Delete) File: .*)$/;
const END_OF_FILE = "*** End of File";

function diffLines(diff: string) {
  const lines = diff.split(/\r?\n/).filter((line) => !ENVELOPE.test(line));
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function sections(diff: string): Section[] {
  const found: Section[] = [];
  let current: Section | undefined;
  const open = () => {
    current ??= { anchors: [], endOfFile: false, lines: [] };
    if (found.at(-1) !== current) found.push(current);
    return current;
  };
  for (const line of diffLines(diff)) {
    if (line.startsWith("@@")) {
      if (!current || current.lines.length > 0 || current.endOfFile) {
        current = { anchors: [], endOfFile: false, lines: [] };
        found.push(current);
      }
      const anchor = line.slice(2).trim();
      if (anchor) current.anchors.push(anchor);
    } else if (line === END_OF_FILE) {
      open().endOfFile = true;
    } else if (line === "") {
      open().lines.push({ kind: " ", text: "" });
    } else if (line[0] === " " || line[0] === "+" || line[0] === "-") {
      open().lines.push({ kind: line[0], text: line.slice(1) });
    } else {
      throw new PatchError(`Invalid line in the diff. Every line must start with a space, + or -:\n${line}`);
    }
  }
  return found.filter((section) => section.lines.length > 0);
}

const sides = (section: Section) => ({
  before: section.lines.filter((line) => line.kind !== "+").map((line) => line.text),
  after: section.lines.filter((line) => line.kind !== "-").map((line) => line.text),
});

export function simplePatchSections(diff: string) {
  const parsed = sections(diff);
  if (parsed.some((section) => section.anchors.length || section.endOfFile)) return;
  return parsed.map(sides);
}

export function patchHunks(diff: string): PatchHunk[] {
  return sections(diff).map((section) => {
    const { before, after } = sides(section);
    return { oldText: before.join("\n"), newText: after.join("\n") };
  });
}

export function createdFileContent(diff: string): string {
  const lines = diffLines(diff).filter((line) => line !== END_OF_FILE).map((line) => {
    if (!line.startsWith("+")) throw new PatchError(`Invalid line for a new file. Every line must start with +:\n${line}`);
    return line.slice(1);
  });
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

const COMPARISONS: ReadonlyArray<(line: string) => string> = [
  (line) => line,
  (line) => line.trimEnd(),
  (line) => line.trim(),
];

function matchesAt(file: readonly string[], wanted: readonly string[], at: number, compare: (line: string) => string) {
  return wanted.every((line, offset) => compare(file[at + offset] ?? "\u0000") === compare(line));
}

function locate(file: readonly string[], wanted: readonly string[], from: number, endOfFile: boolean) {
  if (wanted.length === 0) return endOfFile ? file.length : from;
  const last = file.length - wanted.length;
  if (endOfFile && last >= from) {
    for (const compare of COMPARISONS) {
      if (matchesAt(file, wanted, last, compare)) return last;
    }
  }
  for (const compare of COMPARISONS) {
    for (let at = from; at <= last; at += 1) {
      if (matchesAt(file, wanted, at, compare)) return at;
    }
  }
  return -1;
}

function afterAnchor(file: readonly string[], anchor: string, from: number) {
  const exact = file.indexOf(anchor, from);
  if (exact >= 0) return exact + 1;
  const trimmed = file.findIndex((line, index) => index >= from && line.trim() === anchor);
  if (trimmed >= 0) return trimmed + 1;
  const within = file.findIndex((line, index) => index >= from && line.includes(anchor));
  return within >= 0 ? within + 1 : undefined;
}

function splitLines(original: string) {
  const pieces = original.split("\n");
  const unterminated = pieces.pop() ?? "";
  const text = pieces.map((piece) => piece.endsWith("\r") ? piece.slice(0, -1) : piece);
  const endings = pieces.map((piece) => piece.endsWith("\r") ? "\r\n" : "\n");
  if (unterminated === "") return { text, endings, endsWithNewline: true };
  return { text: [...text, unterminated], endings: [...endings, ""], endsWithNewline: false };
}

function joinLines(text: readonly string[], endings: readonly string[], endsWithNewline: boolean) {
  let inherited = endings.find(Boolean) ?? "\n";
  return text.map((line, index) => {
    if (endings[index]) inherited = endings[index]!;
    return index === text.length - 1 && !endsWithNewline ? line : `${line}${inherited}`;
  }).join("");
}

export function applyFileDiff(original: string, diff: string): string {
  const { text: file, endings, endsWithNewline } = splitLines(original);
  let cursor = 0;
  for (const section of sections(diff)) {
    const missing: string[] = [];
    for (const anchor of section.anchors) {
      const next = afterAnchor(file, anchor, cursor);
      if (next === undefined) missing.push(anchor);
      else cursor = next;
    }
    const { before } = sides(section);
    const at = locate(file, before, cursor, section.endOfFile);
    if (at < 0) {
      const after = section.anchors.length > 0 ? ` after "${section.anchors.join('" and "')}"` : "";
      throw new PatchError(`These lines were not found in the file${after}:\n${before.join("\n")}`);
    }
    if (missing.length > 0 && (before.length === 0 || locate(file, before, at + 1, false) >= 0)) {
      throw new PatchError(`No line in the file contains "${missing.join('" or "')}", and without it these lines could be in more than one place:\n${before.join("\n")}`);
    }
    let read = at;
    let ending = endings[at] || endings[at - 1] || "";
    const lines: string[] = [];
    const lineEndings: string[] = [];
    for (const line of section.lines) {
      if (line.kind === "+") {
        lines.push(line.text);
        lineEndings.push(ending);
        continue;
      }
      ending = endings[read] || ending;
      if (line.kind === " ") {
        lines.push(file[read] ?? line.text);
        lineEndings.push(endings[read] ?? "");
      }
      read += 1;
    }
    file.splice(at, before.length, ...lines);
    endings.splice(at, before.length, ...lineEndings);
    cursor = at + lines.length;
  }
  return joinLines(file, endings, endsWithNewline || original === "");
}
