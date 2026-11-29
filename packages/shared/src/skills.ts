export const SKILL_FILE = "SKILL.md";
export const MAX_SKILL_DESCRIPTION_CHARS = 1_024;

export type SkillSource = "repository" | "drive";

export interface Skill {
  readonly name: string;
  readonly description?: string;
  readonly path: string;
  readonly source: SkillSource;
}

export interface SkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
}

const FRONTMATTER = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const KEY_LINE = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/;
const BLOCK_SCALAR = /^([|>])[+-]?\d*$/;

export function parseSkillFrontmatter(markdown: string): SkillFrontmatter {
  const match = FRONTMATTER.exec(markdown);
  if (!match) return {};
  const lines = match[1]!.split(/\r?\n/);
  const fields: Record<string, string> = {};
  for (let index = 0; index < lines.length; index += 1) {
    const key = KEY_LINE.exec(lines[index]!);
    if (!key) continue;
    const continuation: string[] = [];
    while (index + 1 < lines.length && /^(?:[ \t]+\S|[ \t]*$)/.test(lines[index + 1]!)) {
      continuation.push(lines[index + 1]!);
      index += 1;
    }
    fields[key[1]!] = scalarValue((key[2] ?? "").trim(), continuation);
  }
  return {
    ...(fields.name?.trim() ? { name: fields.name.trim() } : {}),
    ...(fields.description?.trim() ? { description: fields.description.trim() } : {}),
  };
}

function scalarValue(head: string, continuation: string[]): string {
  const block = BLOCK_SCALAR.exec(head);
  if (block) {
    const lines = dedent(continuation);
    return block[1] === "|" ? lines.join("\n") : foldLines(lines);
  }
  if (head.startsWith('"')) return unquoteDouble([head, ...continuation.map((line) => line.trim())].join(" "));
  if (head.startsWith("'")) return unquoteSingle([head, ...continuation.map((line) => line.trim())].join(" "));
  return foldLines([stripComment(head), ...continuation.map((line) => stripComment(line.trim()))]);
}

function dedent(lines: string[]) {
  const indents = lines.filter((line) => line.trim()).map((line) => /^[ \t]*/.exec(line)![0].length);
  const indent = indents.length ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(indent).trimEnd());
}

function foldLines(lines: string[]) {
  return lines.reduce((folded, line) => {
    if (!line) return `${folded}\n`;
    return folded && !folded.endsWith("\n") ? `${folded} ${line}` : `${folded}${line}`;
  }, "").trim();
}

function stripComment(value: string) {
  const comment = value.search(/(^|\s)#/);
  return comment === -1 ? value : value.slice(0, comment).trimEnd();
}

function unquoteDouble(value: string) {
  const end = value.lastIndexOf('"');
  const inner = end > 0 ? value.slice(1, end) : value.slice(1);
  return inner.replace(/\\(["\\/nt])/g, (_, char: string) => (char === "n" ? "\n" : char === "t" ? "\t" : char));
}

function unquoteSingle(value: string) {
  const end = value.lastIndexOf("'");
  return (end > 0 ? value.slice(1, end) : value.slice(1)).replace(/''/g, "'");
}

export function clampSkillDescription(description: string | undefined) {
  const text = description?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > MAX_SKILL_DESCRIPTION_CHARS ? `${text.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1)}…` : text;
}

export function mergeSkills(...groups: ReadonlyArray<ReadonlyArray<Skill>>): Skill[] {
  const byName = new Map<string, Skill>();
  for (const skill of groups.flat()) {
    if (!byName.has(skill.name)) byName.set(skill.name, skill);
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

export function formatSkillFile(skill: { name: string; description?: string; instructions: string }) {
  const description = skill.description?.replace(/\s+/g, " ").trim();
  return [
    "---",
    `name: ${skill.name}`,
    ...(description ? [`description: ${JSON.stringify(description)}`] : []),
    "---",
    "",
    skill.instructions.trim(),
    "",
  ].join("\n");
}
