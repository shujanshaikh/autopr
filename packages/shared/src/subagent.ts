export const MAX_SUBAGENT_DEPTH = 3;
export const MAX_SUBAGENTS_PER_THREAD = 12;
export const MAX_SUBAGENT_REPORT_TURNS = 30;

export type SubagentPlacement = "shared" | "fresh";
export type SubagentStatus = "draft" | "working" | "waiting" | "idle" | "done" | "failed";

export function subagentLabel(path: string) {
  return `Subagent ${path}`;
}

export function subagentDepth(path: string | undefined) {
  return path ? path.split(".").length : 0;
}

export function childSubagentPath(parentPath: string | undefined, index: number) {
  return parentPath ? `${parentPath}.${index}` : String(index);
}

export function resolveSubagentPath(parentPath: string | undefined, ref: string) {
  const path = ref.trim().replace(/^subagent\s+/i, "");
  if (!/^\d+(\.\d+)*$/.test(path)) return undefined;
  if (!parentPath) return path;
  return path.startsWith(`${parentPath}.`) ? path : `${parentPath}.${path}`;
}

export interface SubagentReportEntry {
  threadId: string;
  path: string;
  title: string;
  status: SubagentStatus;
  reportedAt?: number;
  pullRequest?: { number: number; url?: string };
}

export type SubagentMessage =
  | { kind: "report"; reports: SubagentReportEntry[] }
  | { kind: "from_parent"; path: string };

export function subagentReportMetadata(reports: ReadonlyArray<SubagentReportEntry>) {
  return { subagent: { kind: "report", reports } };
}

export function fromParentMetadata(path: string) {
  return { subagent: { kind: "from_parent", path } };
}

const STATUSES: ReadonlyArray<SubagentStatus> = ["draft", "working", "waiting", "idle", "done", "failed"];

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function reportEntry(value: unknown): SubagentReportEntry[] {
  const threadId = field(value, "threadId");
  const path = field(value, "path");
  const title = field(value, "title");
  if (typeof threadId !== "string" || typeof path !== "string" || typeof title !== "string") return [];
  const status = field(value, "status");
  const reportedAt = field(value, "reportedAt");
  const pullRequest = field(value, "pullRequest");
  const number = field(pullRequest, "number");
  const url = field(pullRequest, "url");
  return [{
    threadId,
    path,
    title,
    status: STATUSES.find((candidate) => candidate === status) ?? "done",
    ...(typeof reportedAt === "number" ? { reportedAt } : {}),
    ...(typeof number === "number" ? { pullRequest: { number, ...(typeof url === "string" ? { url } : {}) } } : {}),
  }];
}

export function subagentMessageOf(metadata: unknown): SubagentMessage | undefined {
  const subagent = field(metadata, "subagent");
  const kind = field(subagent, "kind");
  if (kind === "report") {
    const reports = field(subagent, "reports");
    return { kind, reports: Array.isArray(reports) ? reports.flatMap(reportEntry) : [] };
  }
  const path = field(subagent, "path");
  if (kind === "from_parent" && typeof path === "string") return { kind, path };
  return undefined;
}
