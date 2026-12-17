export const PILOT_FACES = ["aviator", "builder", "cool", "scholar", "on-call", "cozy", "royal", "explorer"] as const;
export type PilotFace = (typeof PILOT_FACES)[number];

export const DEFAULT_PILOT_FACE: PilotFace = "aviator";
export const MAX_PILOT_NAME_LENGTH = 60;
export const MAX_PILOT_AUTOMATIC_TURNS = 30;

export const PILOT_RULES_FILE = "AGENTS.md";
export const PILOT_CREW_RULES_FILE = "CREW.md";
export const PILOT_NOTES_FILE = "NOTES.md";
export const PILOT_DIGEST_FILE = "DIGEST.md";
export const DIGEST_NEEDS_YOU_LIMIT = 5;

export type PilotRole = "pilot" | "crew";

export function isPilotFace(value: unknown): value is PilotFace {
  return PILOT_FACES.some((face) => face === value);
}

export type PilotMessageKind = "crew_report" | "from_pilot";

export interface CrewReportEntry {
  threadId: string;
  title: string;
  status: string;
  reportedAt?: number;
  pullRequest?: { number: number; url?: string };
}

export function pilotMessageMetadata(kind: PilotMessageKind, name: string, reports?: ReadonlyArray<CrewReportEntry>) {
  return { pilot: { kind, name, ...(reports ? { reports } : {}) } };
}

function crewReportEntry(value: unknown): CrewReportEntry[] {
  if (typeof value !== "object" || value === null) return [];
  const threadId: unknown = Reflect.get(value, "threadId");
  const title: unknown = Reflect.get(value, "title");
  const status: unknown = Reflect.get(value, "status");
  if (typeof threadId !== "string" || typeof title !== "string") return [];
  const reportedAt: unknown = Reflect.get(value, "reportedAt");
  const pullRequest: unknown = Reflect.get(value, "pullRequest");
  const number: unknown = typeof pullRequest === "object" && pullRequest !== null ? Reflect.get(pullRequest, "number") : undefined;
  const url: unknown = typeof pullRequest === "object" && pullRequest !== null ? Reflect.get(pullRequest, "url") : undefined;
  return [{
    threadId,
    title,
    status: typeof status === "string" ? status : "idle",
    ...(typeof reportedAt === "number" ? { reportedAt } : {}),
    ...(typeof number === "number" ? { pullRequest: { number, ...(typeof url === "string" ? { url } : {}) } } : {}),
  }];
}

export function pilotMessageOf(metadata: unknown): { kind: PilotMessageKind; name: string; reports: CrewReportEntry[] } | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const pilot: unknown = Reflect.get(metadata, "pilot");
  if (typeof pilot !== "object" || pilot === null) return undefined;
  const kind: unknown = Reflect.get(pilot, "kind");
  const name: unknown = Reflect.get(pilot, "name");
  const reports: unknown = Reflect.get(pilot, "reports");
  if (kind !== "crew_report" && kind !== "from_pilot") return undefined;
  return {
    kind,
    name: typeof name === "string" ? name : "",
    reports: Array.isArray(reports) ? reports.flatMap(crewReportEntry) : [],
  };
}

const HEADING = /^#{1,6}\s+(.*?)\s*#*\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/;

export function digestNeedsYou(markdown: string, limit = DIGEST_NEEDS_YOU_LIMIT): string[] {
  const items: string[] = [];
  let inSection = false;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = HEADING.exec(line);
    if (heading) {
      if (inSection) break;
      inSection = /^needs you\b/i.test(heading[1] ?? "");
      continue;
    }
    if (!inSection) continue;
    const item = LIST_ITEM.exec(line)?.[1];
    if (item && !/^(?:none|nothing)\b/i.test(item)) items.push(item);
    if (items.length === limit) break;
  }
  return items;
}
