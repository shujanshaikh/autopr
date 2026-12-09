type DiffSide = "additions" | "deletions";

export type ThreadDiffSearch = {
  diff?: string;
  diffFile?: string;
  line?: number;
  lineEnd?: number;
  side?: DiffSide;
  endSide?: DiffSide;
};

function positiveLineNumber(value: unknown) {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== "" ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function diffSide(value: unknown): DiffSide | undefined {
  return value === "additions" || value === "deletions" ? value : undefined;
}

export function parseThreadDiffSearch(search: Record<string, unknown>): ThreadDiffSearch {
  if (typeof search.diff !== "string" || search.diff.length === 0) return {};
  const parsed: ThreadDiffSearch = {
    diff: search.diff,
    diffFile: typeof search.diffFile === "string" ? search.diffFile : undefined,
    line: positiveLineNumber(search.line),
    lineEnd: positiveLineNumber(search.lineEnd),
    side: diffSide(search.side),
    endSide: diffSide(search.endSide),
  };
  return Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined));
}
