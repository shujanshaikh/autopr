import { Effect, Option } from "effect";

import { type DriveMount, mountDrive } from "../drive";
import { loadDriveInstructions } from "../project-instructions";
import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { shellQuote } from "../sandbox/shell";
import { discoverSkills } from "../skills";
import { snapshotTurn, type TurnSnapshot } from "../turn-snapshot";
import { runWorkspaceSetup } from "../workspace-setup";

export function harnessHomeCommand(workDir: string) {
  return [
    `cd ${shellQuote(workDir)} || exit 0`,
    `if [ -f AGENTS.md ]; then ln -sfn "$PWD/AGENTS.md" "$HOME/AGENTS.md"; else rm -f "$HOME/AGENTS.md"; fi`,
    `printf '@%s/AGENTS.md\\n@%s/CLAUDE.md\\n' "$PWD" "$PWD" > "$HOME/CLAUDE.md"`,
  ].join("\n");
}

export const AUTOPR_MCP_TOKEN_FILE = ".config/autopr/mcp-token";

const CODEX_AUTOPR_BLOCK = `sed -i '/^# >>> autopr >>>$/,/^# <<< autopr <<<$/d' "$HOME/.codex/config.toml"`;

export const FORGET_AUTOPR_MCP_COMMAND = [
  `rm -f "$HOME/${AUTOPR_MCP_TOKEN_FILE}"`,
  "claude mcp remove --scope user autopr >/dev/null 2>&1 || true",
  `[ ! -f "$HOME/.codex/config.toml" ] || ${CODEX_AUTOPR_BLOCK}`,
].join("; ");

export function autoprMcpCommand(url: string) {
  return [
    "set -e",
    `file="$HOME/${AUTOPR_MCP_TOKEN_FILE}"`,
    `mkdir -p "$(dirname "$file")"`,
    `[ -s "$file" ] || (umask 077 && head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$file")`,
    `token=$(cat "$file")`,
    "claude mcp remove --scope user autopr >/dev/null 2>&1 || true",
    `claude mcp add --scope user --transport http autopr ${shellQuote(url)} --header "Authorization: Bearer $token" >/dev/null`,
    `config="$HOME/.codex/config.toml"`,
    `mkdir -p "$HOME/.codex" && touch "$config"`,
    CODEX_AUTOPR_BLOCK,
    `printf '\n# >>> autopr >>>\n[mcp_servers.autopr]\nurl = "%s"\nhttp_headers = { Authorization = "Bearer %s" }\n# <<< autopr <<<\n' ${shellQuote(url)} "$token" >> "$config"`,
    `printf '%s' "$token"`,
  ].join("\n");
}

export const registerAutoprMcp = Effect.fn("registerAutoprMcp")(function* (session: SandboxSession, url: string) {
  const result = yield* sdkCall(session.sandbox.id, () => session.sdk.run(autoprMcpCommand(url), { cwd: session.workDir, timeoutMs: 60_000 }));
  const token = result.stdout.trim();
  if (result.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(token)) {
    return yield* Effect.fail(new Error(`Could not register Autopr's tools with the harness: ${result.stderr.trim().slice(0, 300)}`));
  }
  return token;
});

const pointHarnessAtRepository = (session: SandboxSession) =>
  sdkCall(session.sandbox.id, () => session.sdk.run(harnessHomeCommand(session.workDir), { cwd: session.workDir, timeoutMs: 30_000 })).pipe(
    Effect.flatMap((result) => result.exitCode === 0
      ? Effect.void
      : Effect.logWarning("Could not point the harness at the repository's instructions", result.stderr)),
    Effect.catch((error) => Effect.logWarning("Could not point the harness at the repository's instructions", error)),
  );

export const prepareTurnMachine = Effect.fn("prepareTurnMachine")(function* <E>(
  session: SandboxSession,
  turn: TurnSnapshot,
  drive?: Effect.Effect<DriveMount, E>,
) {
  const mounted = drive
    ? yield* Effect.option(drive.pipe(
        Effect.flatMap((mount) => mountDrive(session, mount)),
        Effect.tapError((error) => Effect.logWarning("Could not mount Drive in the sandbox", error)),
      ))
    : Option.none();
  const mount = Option.getOrUndefined(mounted)?.mount;
  const [driveInstructions, skills, workspaceSetup] = yield* Effect.all([
    mount ? Effect.orElseSucceed(loadDriveInstructions(session, mount), () => []) : Effect.succeed([]),
    Effect.orElseSucceed(discoverSkills(session, mount?.root, mount?.pilotRole !== undefined), () => []),
    runWorkspaceSetup(session).pipe(Effect.tap(() => Effect.ignore(snapshotTurn(session, turn), { log: "Warn" }))),
    pointHarnessAtRepository(session),
  ], { concurrency: "unbounded" });
  return { drive: Option.getOrUndefined(mounted), driveInstructions, skills, workspaceSetup };
});

export type TurnMachine = Effect.Success<ReturnType<typeof prepareTurnMachine>>;
