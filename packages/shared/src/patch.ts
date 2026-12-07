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

const endsWithCarriageReturn = (line: string | undefined) => line?.endsWith("\r") ?? false;

const COMPARISONS: ReadonlyArray<(line: string) => string> = [
  (line) => endsWithCarriageReturn(line) ? line.slice(0, -1) : line,
  (line) => line.trimEnd(),
  (line) => line.trim(),
];

function matchesAt(file: readonly string[], wanted: readonly string[], at: number, compare: (line: string) => string) {
  return wanted.every((line, offset) => compare(file[at + offset] ?? "\u0000") === compare(line));
}

function locate(file: readonly string[], wanted: readonly string[], from: number, endOfFile: boolean) {
  const end = file.at(-1) === "" ? file.length - 1 : file.length;
  if (wanted.length === 0) return endOfFile ? end : from;
  const last = end - wanted.length;
  if (endOfFile && last >= from) {
    for (const compare of COMPARISONS) {
      if (matchesAt(file, wanted, last, compare)) return last;
    }
  }
  for (const compare of COMPARISONS) {
    for (let at = from; at + wanted.length <= file.length; at += 1) {
      if (matchesAt(file, wanted, at, compare)) return at;
    }
  }
  return -1;
}

function afterAnchor(file: readonly string[], anchor: string, from: number) {
  const exact = file.indexOf(anchor, from);
  if (exact >= 0) return exact + 1;
  const loose = file.findIndex((line, index) => index >= from && line.trim() === anchor);
  return loose >= 0 ? loose + 1 : from;
}

export function applyFileDiff(original: string, diff: string): string {
  const file = original.split("\n");
  let cursor = 0;
  for (const section of sections(diff)) {
    for (const anchor of section.anchors) cursor = afterAnchor(file, anchor, cursor);
    const { before } = sides(section);
    const at = locate(file, before, cursor, section.endOfFile);
    if (at < 0) {
      const after = section.anchors.length > 0 ? ` after "${section.anchors.join('" and "')}"` : "";
      throw new PatchError(`These lines were not found in the file${after}:\n${before.join("\n")}`);
    }
    let read = at;
    const neighbour = file[at] === "" && at === file.length - 1 ? file[at - 1] : file[at];
    let ending = endsWithCarriageReturn(neighbour) ? "\r" : "";
    const replacement = section.lines.flatMap((line) => {
      if (line.kind === "+") return [`${line.text}${ending}`];
      const existing = file[read];
      read += 1;
      if (existing !== undefined) ending = endsWithCarriageReturn(existing) ? "\r" : "";
      return line.kind === " " ? [existing ?? line.text] : [];
    });
    file.splice(at, before.length, ...replacement);
    cursor = at + replacement.length;
  }
  return file.join("\n");
}
