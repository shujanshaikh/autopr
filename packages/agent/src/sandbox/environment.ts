import { Effect, Schema } from "effect";

import { SandboxError, SandboxProviderFailure } from "./errors";
import type { SandboxSession } from "./handle";
import { SANDBOX_HOME } from "./repo-path";
import { sdkCall } from "./sdk-attach";
import { SANDBOX_ENV_FILE, shellQuote } from "./shell";

const SANDBOX_ENV_VALUES = `${SANDBOX_HOME}/.autopr/env.json`;
const PRIVATE = { mode: 0o600 };

const decodeValues = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

export type SandboxEnvironmentValues = Readonly<Record<string, string>>;

export const readSandboxEnvironment = Effect.fnUntraced(function* (session: SandboxSession) {
  const { sdk, sandbox } = session;
  if (!(yield* sdkCall(sandbox.id, () => sdk.files.exists(SANDBOX_ENV_VALUES)))) return {};
  const raw = yield* sdkCall(sandbox.id, () => sdk.files.read(SANDBOX_ENV_VALUES));
  return yield* decodeValues(raw).pipe(Effect.mapError(() => new SandboxError({
    sandboxId: sandbox.id,
    reason: new SandboxProviderFailure({ message: "The sandbox environment file is not valid JSON." }),
  })));
});

export function sandboxEnvironmentScript(values: SandboxEnvironmentValues) {
  return Object.entries(values)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `export ${name}=${shellQuote(value)}\n`)
    .join("");
}

export const writeSandboxEnvironment = (session: SandboxSession, values: SandboxEnvironmentValues) =>
  sdkCall(session.sandbox.id, () => session.sdk.files.write({
    [SANDBOX_ENV_VALUES]: JSON.stringify(values),
    [SANDBOX_ENV_FILE]: sandboxEnvironmentScript(values),
  }, PRIVATE));
