import { Effect, Option, Predicate, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { toolInput } from "../tool";
import type { FileLocks } from "./file-locks";
import { machinePath, runGuestScript } from "./guest";
import { ToolFailed, type MachineTool } from "./machine-tool";

const SCRIPT = String.raw`const raw = fs.readFileSync(input.path);
let text;
try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); } catch { fail(input.path + " is not UTF-8 text. Use bash to change it."); }
const bom = text.startsWith("﻿") ? "﻿" : "";
const newlines = (text.match(/\n/g) || []).length;
const crlf = newlines > 0 && (text.match(/\r\n/g) || []).length === newlines;
const plain = (value) => crlf ? value.replace(/\r\n/g, "\n") : value;
const body = plain(text.slice(bom.length));
const loose = (line) => line.normalize("NFKC").trimEnd()
  .replace(/[‘’‚‛]/g, "'")
  .replace(/[“”„‟]/g, '"')
  .replace(/[‐-―−]/g, "-")
  .replace(/[  -   　]/g, " ");
const places = (text, wanted) => {
  const found = [];
  for (let at = text.indexOf(wanted); at !== -1 && found.length <= 20; at = text.indexOf(wanted, at + 1)) found.push(at);
  return found;
};
const lineAt = (text, at) => text.slice(0, at).split("\n").length;
const lines = body.split("\n");
const starts = [];
lines.reduce((at, line) => { starts.push(at); return at + line.length + 1; }, 0);
let looseLines;
const locate = (edit, name) => {
  const oldText = plain(edit.oldText);
  const newText = plain(edit.newText);
  if (oldText === "") fail(name + ".oldText is empty. Give the text to replace, or use write to create a file.");
  const exact = places(body, oldText);
  if (exact.length === 1) return { name, from: exact[0], to: exact[0] + oldText.length, text: newText };
  if (exact.length > 1) fail(name + ".oldText matches on lines " + exact.map((at) => lineAt(body, at)).join(", ") + " of " + input.path + ". Add surrounding lines so it matches exactly once.");
  looseLines = looseLines || lines.map(loose);
  const looseBody = looseLines.join("\n");
  const wholeLines = oldText.endsWith("\n") && newText.endsWith("\n") ? 1 : 0;
  const wanted = oldText.slice(0, oldText.length - wholeLines).split("\n").map(loose).join("\n");
  const near = wanted.trim() === "" ? [] : places(looseBody, wanted);
  if (near.length === 0) fail(name + ".oldText was not found in " + input.path + ". It must match the file exactly, including whitespace. Read the file again and copy the text from it.");
  if (near.length > 1) fail(name + ".oldText matches on lines " + near.map((at) => lineAt(looseBody, at)).join(", ") + " of " + input.path + ". Add surrounding lines so it matches exactly once.");
  const first = lineAt(looseBody, near[0]) - 1;
  const last = lineAt(looseBody, near[0] + wanted.length) - 1;
  const before = looseBody.slice(looseBody.lastIndexOf("\n", near[0] - 1) + 1, near[0]);
  const end = near[0] + wanted.length;
  const lineEnd = looseBody.indexOf("\n", end);
  const after = looseBody.slice(end, lineEnd === -1 ? undefined : lineEnd);
  return { name, from: starts[first], to: starts[last] + lines[last].length, text: before + newText.slice(0, newText.length - wholeLines) + after };
};
const changes = input.edits.map((edit, index) => locate(edit, "edits[" + index + "]")).sort((a, b) => a.from - b.from);
changes.forEach((change, index) => {
  if (index > 0 && change.from < changes[index - 1].to) fail(changes[index - 1].name + " and " + change.name + " overlap in " + input.path + ". Merge them into one edit.");
});
let next = "";
let at = 0;
for (const change of changes) {
  next += body.slice(at, change.from) + change.text;
  at = change.to;
}
next += body.slice(at);
if (next === body) fail("The edit changes nothing in " + input.path + ": the new text equals the old text.");
fs.writeFileSync(input.path, bom + (crlf ? next.replace(/\n/g, "\r\n") : next));
say({});
`;

const EditInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Path of the file, relative to the repository or absolute" }),
  edits: Schema.Array(Schema.Struct({
    oldText: Schema.String.annotate({ description: "Text in the file to replace. It must occur exactly once in the file and not overlap another edit" }),
    newText: Schema.String.annotate({ description: "Text to put in its place" }),
  })).annotate({ description: "One or more replacements. Each is matched against the file as it was before this call" }),
});

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export function editInput(input: unknown) {
  if (!Predicate.isObject(input)) return input;
  const { path, edits, oldText, newText } = input;
  const listed = Predicate.isString(edits) ? Option.getOrUndefined(decodeJson(edits)) : edits;
  const list = Array.isArray(listed) ? listed : Predicate.isObject(listed) ? [listed] : [];
  return { path, edits: Predicate.isString(oldText) && Predicate.isString(newText) ? [...list, { oldText, newText }] : list };
}

export const editTool = (session: SandboxSession, locked: FileLocks): MachineTool<typeof EditInput.Type> => ({
  name: "edit",
  description: "Change a file by replacing exact text. Put every change to one file in one call, as separate entries of edits. Keep each oldText as short as it can be while it still occurs only once.",
  inputSchema: toolInput(EditInput, editInput),
  call: Effect.fnUntraced(function* ({ path: requested, edits }) {
    if (edits.length === 0) return yield* new ToolFailed({ message: "edits is empty. Give at least one replacement with oldText and newText." });
    const path = machinePath(session, requested);
    yield* locked(path, runGuestScript(session, SCRIPT, { path, edits }));
    return `Edited ${requested}: ${edits.length} ${edits.length === 1 ? "replacement" : "replacements"}.`;
  }),
});
