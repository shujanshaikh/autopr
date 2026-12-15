import type { CrewSummary } from "@autopr/backend/convex/lib/pilot";
import { pilotMessageOf } from "@autopr/shared/pilot";

const MAX_REPORT_MESSAGE_CHARS = 3_000;
const MAX_TRANSCRIPT_MESSAGE_CHARS = 4_000;
const MAX_SINGLE_MESSAGE_CHARS = 100_000;

export interface CrewMessage {
  role: string;
  parts: ReadonlyArray<unknown>;
  metadata?: unknown;
  createdAt?: number;
}

function partText(part: unknown) {
  if (typeof part !== "object" || part === null || Reflect.get(part, "type") !== "text") return undefined;
  const text: unknown = Reflect.get(part, "text");
  return typeof text === "string" && text.trim() ? text.trim() : undefined;
}

function isToolPart(part: unknown) {
  const type: unknown = typeof part === "object" && part !== null ? Reflect.get(part, "type") : undefined;
  return typeof type === "string" && (type.startsWith("tool-") || type === "dynamic-tool");
}

function attachmentLines(message: CrewMessage) {
  return message.parts.flatMap((part) => {
    if (typeof part !== "object" || part === null || Reflect.get(part, "type") !== "file") return [];
    const url: unknown = Reflect.get(part, "url");
    const mediaType: unknown = Reflect.get(part, "mediaType");
    const filename: unknown = Reflect.get(part, "filename");
    if (typeof url !== "string" || !/^https?:/.test(url)) return [];
    const type = typeof mediaType === "string" ? mediaType : "file";
    return [`Attachment ${typeof filename === "string" && filename ? filename : type} (${type}), download within an hour: ${url}`];
  });
}

function messageText(message: CrewMessage) {
  return message.parts.flatMap((part) => partText(part) ?? []).join("\n\n");
}

function closingText({ parts }: CrewMessage) {
  const closing = parts.slice(parts.findLastIndex(isToolPart) + 1).flatMap((part) => partText(part) ?? []);
  return closing.length > 0 ? closing.join("\n\n") : parts.flatMap((part) => partText(part) ?? []).at(-1) ?? "";
}

export function clip(text: string, limit: number, hint: string) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[${text.length - limit} more characters; ${hint}]`;
}

export function lastAssistantText(messages: ReadonlyArray<CrewMessage>) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return undefined;
    const text = message?.role === "assistant" ? closingText(message) : "";
    if (text) return text;
  }
  return undefined;
}

export function reportedTurn(messages: ReadonlyArray<CrewMessage>, reportedAt: number) {
  const turn = messages.filter((message) => (message.createdAt ?? 0) <= reportedAt);
  return { lastMessage: lastAssistantText(turn), movedOn: turn.length < messages.length };
}

function crewThreadFacts(thread: CrewSummary) {
  const pullRequest = thread.pullRequest;
  const checks = pullRequest?.checks
    ? `, checks ${pullRequest.checks.passed} passed / ${pullRequest.checks.failed} failed / ${pullRequest.checks.pending} pending`
    : "";
  return [
    thread.status,
    thread.branch ? `branch ${thread.branch}` : undefined,
    pullRequest
      ? `PR #${pullRequest.number}${pullRequest.draft ? " draft" : ""}${pullRequest.state ? ` ${pullRequest.state}` : ""}${checks}${pullRequest.autopilot ? `, ${pullRequest.autopilot}` : ""}`
      : "no PR",
    thread.uncommittedChanges ? "uncommitted changes" : undefined,
    thread.issue ? `last run failed: ${thread.issue}` : undefined,
  ].filter(Boolean).join(" | ");
}

export function describeCrewThread(thread: CrewSummary) {
  return `${thread.threadId} "${thread.title}" | ${crewThreadFacts(thread)}`;
}

export function formatRoster(crew: ReadonlyArray<CrewSummary>, show: "crew" | "archived" = "crew") {
  const archived = crew.filter((thread) => thread.status === "archived");
  const listed = show === "archived" ? archived : crew.filter((thread) => thread.status !== "archived");
  const heading = show === "archived" ? "Your archived crew threads" : "Your crew";
  return [
    listed.length === 0 ? `${heading}: none.` : `${heading} (${listed.length}):`,
    ...listed.map((thread) => `- ${describeCrewThread(thread)}`),
    show === "crew" && archived.length > 0 ? `${archived.length} archived, not listed here.` : undefined,
  ].filter(Boolean).join("\n");
}

const MAX_DIFF_CHARS = 40_000;

export function threadDiffText(heading: string, output: string, path?: string) {
  const diff = output.trim();
  return [
    heading,
    diff
      ? clip(diff, MAX_DIFF_CHARS, "pass path to read one file or folder")
      : path ? `No changes in ${path} against its base branch.` : "No changes against its base branch.",
  ].join("\n\n");
}

const MOVED_ON = "The thread has already started another turn. Its next report follows when that turn ends.";

export function crewReportText(reports: ReadonlyArray<CrewSummary & { lastMessage?: string; movedOn?: boolean }>) {
  const count = reports.length === 1 ? "1 crew thread" : `${reports.length} crew threads`;
  return [
    `Crew report: ${count} finished a turn.`,
    ...reports.map((report) => [
      `**${report.title}** (thread \`${report.threadId}\`): ${crewThreadFacts(report)}`,
      report.lastMessage
        ? clip(report.lastMessage, MAX_REPORT_MESSAGE_CHARS, "use crew_read with messages 1 for all of it")
        : report.movedOn ? undefined : "The thread ended its turn without a message.",
      report.movedOn ? MOVED_ON : undefined,
    ].filter(Boolean).join("\n\n")),
  ].join("\n\n---\n\n");
}

export function crewTranscript(messages: ReadonlyArray<CrewMessage>, count: number) {
  const latest = messages.slice(-Math.min(20, Math.max(1, Math.floor(count))));
  if (latest.length === 0) return "This thread has no messages yet.";
  const limit = latest.length === 1 ? MAX_SINGLE_MESSAGE_CHARS : MAX_TRANSCRIPT_MESSAGE_CHARS;
  return latest.map((message) => {
    const speaker = message.role === "assistant"
      ? "Thread"
      : pilotMessageOf(message.metadata)?.kind === "from_pilot" ? "You (Pilot)" : "User";
    const tools = message.parts.filter(isToolPart).length;
    const attachments = attachmentLines(message);
    const text = (latest.length > 1 && message.role === "assistant" ? closingText(message) : messageText(message)) || (tools > 0 || attachments.length > 0 ? "" : "(no text)");
    return [`### ${speaker}${tools > 0 ? ` (${tools} tool calls)` : ""}`, clip(text, limit, "read this message on its own (messages 1) for the rest"), ...attachments]
      .filter(Boolean).join("\n");
  }).join("\n\n");
}
