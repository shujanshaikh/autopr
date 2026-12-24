import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { ToolRequest } from "@autopr/agent";
import { isInside, localPath, type LocalHost } from "@autopr/agent/local";
import { PATCH_TOOL } from "@autopr/shared/patch";
import { Predicate } from "effect";

export const PERMISSION_MODES = ["ask", "edits", "full"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface Place {
  readonly host: Pick<LocalHost, "platform" | "home">;
  readonly workDir: string;
  readonly ownDirs: readonly string[];
}

export interface Permissions {
  readonly mode: PermissionMode;
  readonly remembered: readonly string[];
}

export interface Question {
  readonly title: string;
  readonly detail: string;
  readonly remember?: { readonly key: string; readonly label: string } | undefined;
}

export const EDITS_KEY = "edits";
const READ_KEY = "read:";
const COMMAND_KEY = "run:";

const COMMON_FLAGS = /^-[A-NP-Za-np-z0-9]+$/;
const GIT_FLAGS = new Set([
  "--abbrev-ref", "--all", "--branch", "--cached", "--decorate", "--exclude-standard", "--graph", "--name-only", "--name-status",
  "--no-color", "--numstat", "--oneline", "--others", "--patch", "--porcelain", "--short", "--shortstat", "--show-current",
  "--show-toplevel", "--staged", "--stat", "--summary",
]);
const GIT_VALUE_FLAGS = /^--(?:author|format|max-count|pretty|since|until|unified)=[^=]*$/;
const GIT_READS = new Set(["diff", "grep", "log", "ls-files", "rev-parse", "show", "status"]);
const SEARCH_FLAGS = new Set(["--files", "--hidden", "--ignore-case", "--line-number", "--no-heading", "--recursive", "--word-regexp"]);
const FOLLOWS_LINKS = /^-[A-Za-z0-9]*[RL]/;
const PLAIN_READS = new Set(["cat", "grep", "head", "ls", "pwd", "rg", "tail", "wc"]);

function words(command: string): string[] | undefined {
  const found: string[] = [];
  let rest = command.trim();
  while (rest) {
    const word = /^(?:'[^']*'|"[^"$`\\!]*"|[A-Za-z0-9_@%+=:,./^-])+/.exec(rest)?.[0];
    if (!word) return undefined;
    found.push(word.replace(/'([^']*)'|"([^"]*)"/g, "$1$2"));
    rest = rest.slice(word.length);
    if (rest && !/^[ \t]/.test(rest)) return undefined;
    rest = rest.trimStart();
  }
  return found;
}

function realTarget(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realTarget(parent), basename(path));
  }
}

const within = (place: Place, folders: readonly string[], path: string) => {
  const target = realTarget(path);
  return folders.some((folder) => isInside(place.host, realTarget(folder), target));
};

const staysInside = (place: Place, word: string) =>
  !/^[/~]|^[A-Za-z]:|(?:^|[/=:])\.\.(?:\/|$)/.test(word) && within(place, [place.workDir], localPath(place.host, place.workDir, word));

export function onlyReads(place: Place, command: string) {
  const [program = "", ...rest] = words(command) ?? [];
  const git = program === "git";
  if (git ? !GIT_READS.has(rest[0] ?? "") : !PLAIN_READS.has(program)) return false;
  return (git ? rest.slice(1) : rest).every((word) => {
    if (!word.startsWith("-")) return staysInside(place, word);
    if ((program === "grep" || program === "rg") && FOLLOWS_LINKS.test(word)) return false;
    if (word === "--" || COMMON_FLAGS.test(word)) return true;
    return git ? GIT_FLAGS.has(word) || GIT_VALUE_FLAGS.test(word) : SEARCH_FLAGS.has(word);
  });
}

const text = (input: unknown, key: string) => {
  const value = Predicate.isObject(input) ? input[key] : undefined;
  return Predicate.isString(value) ? value : undefined;
};

function readQuestion(place: Place, permissions: Permissions, path: string): Question | undefined {
  const target = localPath(place.host, place.workDir, path);
  const allowed = permissions.remembered.flatMap((key) => key.startsWith(READ_KEY) ? [key.slice(READ_KEY.length)] : []);
  if (within(place, [place.workDir, ...place.ownDirs, ...allowed], target)) return undefined;
  const folder = dirname(target);
  return { title: "Read a file outside this folder", detail: target, remember: { key: `${READ_KEY}${folder}`, label: `Always allow reading ${folder}` } };
}

function editQuestion(place: Place, permissions: Permissions, path: string): Question | undefined {
  const target = localPath(place.host, place.workDir, path);
  if (!within(place, [place.workDir, ...place.ownDirs], target)) return { title: "Change a file outside this folder", detail: target };
  if (realTarget(target).split(/[\\/]/).some((part) => part.toLowerCase() === ".git")) return { title: "Change Git's own files", detail: target };
  if (permissions.mode === "edits" || permissions.remembered.includes(EDITS_KEY)) return undefined;
  return { title: "Change a file", detail: path, remember: { key: EDITS_KEY, label: "Allow all edits in this thread" } };
}

function commandQuestion(place: Place, permissions: Permissions, input: unknown, background: boolean): Question | undefined {
  const command = text(input, "command") ?? "";
  const cwd = text(input, "cwd");
  const outside = cwd !== undefined && !within(place, [place.workDir], localPath(place.host, place.workDir, cwd));
  const key = `${COMMAND_KEY}${JSON.stringify([command, cwd ?? ""])}`;
  if (permissions.remembered.includes(key)) return undefined;
  if (!background && !outside && onlyReads(place, command) && (cwd === undefined || cwd === ".")) return undefined;
  return {
    title: background ? "Start a background process" : "Run a command",
    detail: outside ? `${command}\n\nin ${cwd}` : command,
    remember: { key, label: "Always allow this command in this thread" },
  };
}

export function questionFor(place: Place, permissions: Permissions, { toolName, input }: Pick<ToolRequest, "toolName" | "input">): Question | undefined {
  if (permissions.mode === "full") return undefined;
  switch (toolName) {
    case "read":
      return readQuestion(place, permissions, text(input, "path") ?? ".");
    case "edit":
    case "write":
      return editQuestion(place, permissions, text(input, "path") ?? ".");
    case PATCH_TOOL:
      return editQuestion(place, permissions, text(Predicate.isObject(input) ? input.operation : undefined, "path") ?? ".");
    case "bash":
      return commandQuestion(place, permissions, input, false);
    case "start_process":
      return commandQuestion(place, permissions, input, true);
    case "process_logs":
    case "stop_process":
      return undefined;
    default:
      return { title: `Use ${toolName}`, detail: JSON.stringify(input) };
  }
}

export const describePermissions = (mode: PermissionMode) =>
  mode === "full"
    ? "The user lets you read, edit and run commands on this computer without asking. That makes you responsible for every effect: do nothing destructive or hard to undo that they did not ask for."
    : mode === "edits"
      ? "You can read and edit files in the working folder freely. Most commands, and anything outside that folder, wait for the user's approval, so combine related steps into one clear command."
      : "You can read files in the working folder freely. Edits, most commands, and anything outside that folder wait for the user's approval, so ask for few, clear steps.";
