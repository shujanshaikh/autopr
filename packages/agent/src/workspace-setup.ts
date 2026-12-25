import { WORKSPACE_ARTIFACTS_DIR } from "@autopr/shared/workspace-artifacts";
import { Effect } from "effect";

import type { SandboxSession } from "./sandbox/handle";
import { sdkCall } from "./sandbox/sdk-attach";

export const WORKSPACE_SETUP_PATH = ".autopr/setup.sh";
const SETUP_TIMEOUT_SECONDS = 15 * 60;
const OUTPUT_TAIL_BYTES = 4_000;

export type WorkspaceSetup =
  | { readonly status: "none" }
  | { readonly status: "ready" }
  | { readonly status: "failed"; readonly exitCode: number; readonly logPath?: string; readonly output: string };

const setupPreamble = (whenLocked: string, whenLinked = ":") => [
  `mkdir -p ${WORKSPACE_ARTIFACTS_DIR} && { [ -e ${WORKSPACE_ARTIFACTS_DIR}/.gitignore ] || printf '*\\n' > ${WORKSPACE_ARTIFACTS_DIR}/.gitignore; }`,
  `setup=${WORKSPACE_SETUP_PATH}`,
  `if [ -L "$setup" ]; then ${whenLinked}; fi`,
  `if [ ! -f "$setup" ]; then echo none; exit 0; fi`,
  `dir=$(git rev-parse --absolute-git-dir) || exit 1`,
  `hash=$(git hash-object -- "$setup") || exit 1`,
  `marker="$dir/autopr-setup.done"`,
  `log="$dir/autopr-setup.log"`,
  `if command -v flock >/dev/null 2>&1; then exec 9>"$dir/autopr-setup.lock"; ${whenLocked}; fi`,
  `if [ "$(cat "$marker" 2>/dev/null)" = "$hash" ]; then echo "cached 0 $log"; exit 0; fi`,
];

const CHECK_COMMAND = setupPreamble("flock -n 9 || exit 1", "exit 1").join("\n");

const SETUP_COMMAND = [
  ...setupPreamble("flock 9"),
  `timeout -k 30 ${SETUP_TIMEOUT_SECONDS} bash "$setup" 9>&- >"$log" 2>&1 </dev/null`,
  `code=$?`,
  `if [ "$code" -eq 0 ]; then printf '%s\\n' "$hash" >"$marker"; else rm -f "$marker"; fi`,
  `echo "ran $code $log"`,
  `if [ "$code" -ne 0 ]; then tail -c ${OUTPUT_TAIL_BYTES} "$log"; fi`,
].join("\n");

const HEADER = /^(none|cached|ran)(?: (\d+) (.+))?$/;

export function parseWorkspaceSetup(result: { exitCode?: number | null; stdout: string; output?: string; timedOut?: boolean }): WorkspaceSetup {
  const newline = result.stdout.indexOf("\n");
  const header = HEADER.exec((newline === -1 ? result.stdout : result.stdout.slice(0, newline)).trim());
  if (result.timedOut || result.exitCode !== 0 || !header) {
    return {
      status: "failed",
      exitCode: result.timedOut ? 124 : result.exitCode ?? 1,
      output: (result.output || result.stdout).slice(-OUTPUT_TAIL_BYTES).trim(),
    };
  }
  const [, state, code, logPath] = header;
  if (state === "none") return { status: "none" };
  const exitCode = Number(code);
  if (exitCode === 0) return { status: "ready" };
  return {
    status: "failed",
    exitCode,
    logPath,
    output: newline === -1 ? "" : result.stdout.slice(newline + 1).trim(),
  };
}

export const runWorkspaceSetup = Effect.fn("runWorkspaceSetup")(function* (session: SandboxSession) {
  const result = yield* sdkCall(session.sandbox.id, () => session.sdk.run(SETUP_COMMAND, {
    cwd: session.workDir,
    timeoutMs: (SETUP_TIMEOUT_SECONDS + 60) * 1_000,
    maxOutputBytes: 64 * 1024,
  }));
  return parseWorkspaceSetup(result);
});

export const settledWorkspaceSetup = Effect.fn("settledWorkspaceSetup")(function* (session: SandboxSession) {
  const result = yield* sdkCall(session.sandbox.id, (signal) => session.sdk.run(CHECK_COMMAND, {
    cwd: session.workDir,
    timeoutMs: 30_000,
    maxOutputBytes: 64 * 1024,
    signal,
  }));
  const setup = parseWorkspaceSetup(result);
  return setup.status === "failed" ? undefined : setup;
}, Effect.orElseSucceed(() => undefined));
