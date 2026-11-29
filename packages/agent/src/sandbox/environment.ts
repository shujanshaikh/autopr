import { Effect, Schema } from "effect";

import { SandboxError, SandboxProviderFailure } from "./errors";
import { ENV_NAME_PATTERN, runSandboxCommand } from "./execute";
import type { SandboxSession } from "./handle";
import { SANDBOX_HOME } from "./repo-path";
import { sdkCall } from "./sdk-attach";
import { SANDBOX_ENV_FILE, shellQuote } from "./shell";

const SANDBOX_ENV_VALUES = `${SANDBOX_HOME}/.autopr/env.json`;
const PRIVATE = { mode: 0o600 };

const decodeValues = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

export type SandboxEnvironmentValues = Readonly<Record<string, string>>;

export const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  "AUTOPR_ENV_VERSION", "BASHOPTS", "BASH_ENV", "BASH_VERSINFO", "CDPATH", "DISPLAY", "ENV", "EUID", "GROUPS", "HOME", "IFS",
  "LD_LIBRARY_PATH", "LD_PRELOAD", "LOGNAME", "OLDPWD", "PATH", "PPID", "PWD", "SHELL", "SHELLOPTS", "UID", "USER", "XAUTHORITY",
]);

const RESERVED_ENV_PREFIXES = ["ASCII_", "BOAT_", "BOX_", "SANDBOX_SDK_"];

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

const VERSION_LINE = /^AUTOPR_ENV_VERSION='([^']*)'$/m;

export const readSandboxEnvironmentVersion = Effect.fnUntraced(function* (session: SandboxSession) {
  const { sdk, sandbox } = session;
  if (!(yield* sdkCall(sandbox.id, () => sdk.files.exists(SANDBOX_ENV_FILE)))) return "";
  const script = yield* sdkCall(sandbox.id, () => sdk.files.read(SANDBOX_ENV_FILE));
  return VERSION_LINE.exec(script)?.[1] ?? "";
});

export function sandboxEnvironmentScript(values: SandboxEnvironmentValues, version = "") {
  return `AUTOPR_ENV_VERSION=${shellQuote(version)}\n` + Object.entries(values)
    .filter(([name]) => isProjectEnvName(name))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `export ${name}=${shellQuote(value)}\n`)
    .join("");
}

export const writeSandboxEnvironment = Effect.fnUntraced(function* (
  session: SandboxSession,
  values: SandboxEnvironmentValues,
  version = "",
) {
  const staged = `.staged-${yield* Effect.sync(() => crypto.randomUUID())}`;
  const files = [SANDBOX_ENV_VALUES, SANDBOX_ENV_FILE];
  const install = files.map((file) => `mv -f ${shellQuote(file + staged)} ${shellQuote(file)}`).join(" && ");
  const discard = `rm -f ${files.map((file) => shellQuote(file + staged)).join(" ")}`;
  const installed = yield* sdkCall(session.sandbox.id, () => session.sdk.files.write({
    [SANDBOX_ENV_VALUES + staged]: JSON.stringify(values),
    [SANDBOX_ENV_FILE + staged]: sandboxEnvironmentScript(values, version),
  }, PRIVATE)).pipe(
    Effect.andThen(runSandboxCommand(session, `${install} || { ${discard}; exit 1; }`, { cwd: SANDBOX_HOME })),
    Effect.onError(() => runSandboxCommand(session, discard, { cwd: SANDBOX_HOME }).pipe(Effect.ignore)),
  );
  if (installed.exitCode !== 0) {
    return yield* new SandboxError({
      sandboxId: session.sandbox.id,
      reason: new SandboxProviderFailure({ message: "Could not install the sandbox environment file." }),
    });
  }
});
