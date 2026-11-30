import { turnSnapshotRefPrefix } from "@autopr/shared/thread-diff";
import { Clock, Effect } from "effect";

import type { SandboxSession } from "./sandbox/handle";
import { sdkCall } from "./sandbox/sdk-attach";
import { shellQuote } from "./sandbox/shell";

export interface TurnSnapshot {
  readonly threadId: string;
  readonly label: string;
}

export function turnSnapshotCommand(snapshot: TurnSnapshot, startedAt: number) {
  const label = snapshot.label.replace(/\s+/g, " ").trim().slice(0, 120) || "Turn";
  return [
    "git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0",
    "set -e",
    "dir=$(mktemp -d)",
    "trap 'rm -rf \"$dir\"' EXIT",
    "index=\"$dir/index\"",
    "cp -p \"$(git rev-parse --git-path index)\" \"$index\" 2>/dev/null || true",
    "GIT_INDEX_FILE=\"$index\" git add -A",
    "tree=$(GIT_INDEX_FILE=\"$index\" git write-tree)",
    "parent=$(git rev-parse -q --verify HEAD || true)",
    `commit=$(printf '%s\\n' ${shellQuote(label)} | git -c user.name=AutoPR -c user.email=autopr@users.noreply.github.com commit-tree "$tree" \${parent:+-p "$parent"})`,
    `git update-ref ${shellQuote(`${turnSnapshotRefPrefix(snapshot.threadId)}/${startedAt}`)} "$commit"`,
  ].join("\n");
}

export const snapshotTurn = Effect.fn("snapshotTurn")(function* (session: SandboxSession, snapshot: TurnSnapshot) {
  const command = turnSnapshotCommand(snapshot, yield* Clock.currentTimeMillis);
  const result = yield* sdkCall(session.sandbox.id, () => session.sdk.run(command, { cwd: session.workDir, timeoutMs: 60_000 }));
  if (result.exitCode !== 0) yield* Effect.logWarning("Could not snapshot the turn's starting files", result.stderr);
});
