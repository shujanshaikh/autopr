import { Effect, Schema } from "effect";

import { SandboxError, SandboxProviderFailure } from "./errors";
import { ENV_NAME_PATTERN, runSandboxCommand } from "./execute";
import type { SandboxSession } from "./handle";
import { SANDBOX_HOME } from "./repo-path";
import { sdkCall } from "./sdk-attach";
import { SANDBOX_ENV_FILE, shellQuote, unloadSandboxEnv } from "./shell";

const SANDBOX_ENV_VALUES = `${SANDBOX_HOME}/.autopr/env.json`;
const SANDBOX_ENV_LOCK = `${SANDBOX_HOME}/.autopr/env.lock`;
const PRIVATE = { mode: 0o600 };

const decodeValues = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

export type SandboxEnvironmentValues = Readonly<Record<string, string>>;

const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  "AUTOPR_ENV_NAMES", "AUTOPR_ENV_REVISION", "BASHOPTS", "BASH_ENV", "BASH_VERSINFO", "CDPATH", "DISPLAY", "ENV", "EUID", "GCONV_PATH",
  "GLIBC_TUNABLES", "GROUPS", "HOME", "IFS", "LOCPATH", "LOGNAME", "MALLOC_CHECK_", "MALLOC_PERTURB_", "OLDPWD", "PATH",
  "PPID", "PWD", "SHELL", "SHELLOPTS", "UID", "USER", "XAUTHORITY",
]);

const RESERVED_ENV_PREFIXES = ["ASCII_", "BOAT_", "BOX_", "LD_", "SANDBOX_SDK_"];

export const isProjectEnvName = (name: string) => ENV_NAME_PATTERN.test(name)
  && !RESERVED_ENV_NAMES.has(name)
  && !RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));

export const readSandboxEnvironment = Effect.fnUntraced(function* (session: SandboxSession) {
  const { sdk, sandbox } = session;
  if (!(yield* sdkCall(sandbox.id, () => sdk.files.exists(SANDBOX_ENV_VALUES)))) return {};
  const raw = yield* sdkCall(sandbox.id, () => sdk.files.read(SANDBOX_ENV_VALUES));
  const values = yield* decodeValues(raw).pipe(Effect.mapError(() => new SandboxError({
    sandboxId: sandbox.id,
    reason: new SandboxProviderFailure({ message: "The sandbox environment file is not valid JSON." }),
  })));
  return Object.fromEntries(Object.entries(values).filter(([name]) => isProjectEnvName(name)));
});

const REVISION_LINE = /^AUTOPR_ENV_REVISION=(\d+)\n/;

export const readSandboxEnvironmentRevision = Effect.fnUntraced(function* (session: SandboxSession) {
  const { sdk, sandbox } = session;
  if (!(yield* sdkCall(sandbox.id, () => sdk.files.exists(SANDBOX_ENV_FILE)))) return 0;
  const script = yield* sdkCall(sandbox.id, () => sdk.files.read(SANDBOX_ENV_FILE));
  return Number(REVISION_LINE.exec(script)?.[1] ?? 0);
});

export const clearSandboxEnvironment = Effect.fnUntraced(function* (session: SandboxSession) {
  const cleared = yield* runSandboxCommand(
    session,
    `${unloadSandboxEnv}\nrm -f ${shellQuote(SANDBOX_ENV_VALUES)} ${shellQuote(SANDBOX_ENV_FILE)}`,
    { cwd: SANDBOX_HOME },
  );
  if (cleared.exitCode !== 0) {
    return yield* new SandboxError({
      sandboxId: session.sandbox.id,
      reason: new SandboxProviderFailure({ message: "Could not clear the sandbox environment file." }),
    });
  }
});

export function sandboxEnvironmentScript(values: SandboxEnvironmentValues, revision = 0) {
  const entries = Object.entries(values)
    .filter(([name]) => isProjectEnvName(name))
    .sort(([left], [right]) => left.localeCompare(right));
  return `AUTOPR_ENV_REVISION=${Math.trunc(revision)}\n`
    + `AUTOPR_ENV_NAMES=${shellQuote(entries.map(([name]) => name).join(" "))}\n`
    + entries.map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join("");
}

export const writeSandboxEnvironment = Effect.fnUntraced(function* (
  session: SandboxSession,
  values: SandboxEnvironmentValues,
  revision?: number,
) {
  const staged = `.staged-${yield* Effect.sync(() => crypto.randomUUID())}`;
  const files = [SANDBOX_ENV_VALUES, SANDBOX_ENV_FILE];
  const moves = files.map((file) => `mv -f ${shellQuote(file + staged)} ${shellQuote(file)}`).join(" && ");
  const discard = `rm -f ${files.map((file) => shellQuote(file + staged)).join(" ")}`;
  const install = [
    unloadSandboxEnv,
    `exec 8>${shellQuote(SANDBOX_ENV_LOCK)} || { ${discard}; exit 1; }`,
    `flock 8 || { ${discard}; exit 1; }`,
    ...(revision === undefined ? [] : [
      "current=0",
      `if [ -r ${SANDBOX_ENV_FILE} ]; then IFS= read -r first < ${SANDBOX_ENV_FILE} || true; current="\${first#AUTOPR_ENV_REVISION=}"; fi`,
      'case "$current" in ""|*[!0-9]*) current=0 ;; esac',
      `if [ "$current" -gt ${Math.trunc(revision)} ]; then ${discard}; exit 0; fi`,
    ]),
    `${moves} || { ${discard}; exit 1; }`,
  ].join("\n");
  const installed = yield* sdkCall(session.sandbox.id, () => session.sdk.files.write({
    [SANDBOX_ENV_VALUES + staged]: JSON.stringify(values),
    [SANDBOX_ENV_FILE + staged]: sandboxEnvironmentScript(values, revision ?? 0),
  }, PRIVATE)).pipe(
    Effect.andThen(runSandboxCommand(session, install, { cwd: SANDBOX_HOME })),
    Effect.onError(() => runSandboxCommand(session, discard, { cwd: SANDBOX_HOME }).pipe(Effect.ignore)),
  );
  if (installed.exitCode !== 0) {
    return yield* new SandboxError({
      sandboxId: session.sandbox.id,
      reason: new SandboxProviderFailure({ message: "Could not install the sandbox environment file." }),
    });
  }
});
