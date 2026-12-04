import { Effect, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { SANDBOX_HOME } from "../sandbox/repo-path";
import { sdkCall } from "../sandbox/sdk-attach";
import { shellQuote } from "../sandbox/shell";

export const AUTOPR_LLM_TOKEN_FILE = ".config/autopr/llm-token";

const CLAUDE_SETTINGS = `${SANDBOX_HOME}/.claude/settings.json`;
const OPEN = "# >>> autopr-llm >>>";
const CLOSE = "# <<< autopr-llm <<<";

export class ModelRouteError extends Schema.TaggedError<ModelRouteError>()("ModelRouteError", {
  message: Schema.String,
}) {}

export function llmRouteCommand(url: string) {
  const provider = [
    "",
    OPEN,
    "[model_providers.autopr]",
    'name = "Autopr"',
    'base_url = "%s"',
    'wire_api = "responses"',
    "",
    "[model_providers.autopr.auth]",
    'command = "cat"',
    'args = ["%s"]',
    CLOSE,
    "",
  ].join("\\n");
  return [
    "set -e",
    `file="$HOME/${AUTOPR_LLM_TOKEN_FILE}"`,
    `base=${shellQuote(`${url}/openai/v1`)}`,
    `config="$HOME/.codex/config.toml"`,
    `mkdir -p "$(dirname "$file")" "$HOME/.codex" "$HOME/.claude"`,
    `exec 9>"$file.lock"`,
    "flock 9",
    `[ -s "$file" ] || (umask 077 && head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$file")`,
    `rm -f "$HOME/.codex/auth.json"`,
    `touch "$config"`,
    `if ! grep -qxF 'model_provider = "autopr"' "$config" || ! grep -qxF "base_url = \\"$base\\"" "$config" || ! grep -qxF "args = [\\"$file\\"]" "$config"; then`,
    `  sed -i -e '/^${OPEN}$/,/^${CLOSE}$/d' -e '0,/^[[:space:]]*\\[/{/^[[:space:]]*model_provider[[:space:]]*=/d}' "$config"`,
    `  { printf '${OPEN}\\nmodel_provider = "autopr"\\n${CLOSE}\\n'; cat "$config"; printf '${provider}' "$base" "$file"; } > "$config.autopr"`,
    `  mv "$config.autopr" "$config"`,
    "fi",
    `cat "$file"`,
    "echo",
    `cat "$HOME/.claude/settings.json" 2>/dev/null || true`,
  ].join("\n");
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function routedClaudeSettings(current: string, url: string, token: string) {
  const settings = record(parsed(current));
  const { ANTHROPIC_AUTH_TOKEN: _bearer, ...env } = record(settings.env);
  const routed = { ...settings, env: { ...env, ANTHROPIC_BASE_URL: `${url}/anthropic`, ANTHROPIC_API_KEY: token } };
  return JSON.stringify(routed) === JSON.stringify(parsed(current)) ? undefined : `${JSON.stringify(routed, null, 2)}\n`;
}

export const routeHarnessModels = Effect.fn("routeHarnessModels")(function* (session: SandboxSession, url: string) {
  const { id } = session.sandbox;
  const result = yield* sdkCall(id, () => session.sdk.run(llmRouteCommand(url), { cwd: session.workDir, timeoutMs: 60_000 }));
  const [token = "", ...settings] = result.stdout.split("\n");
  if (result.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(token)) {
    return yield* new ModelRouteError({
      message: `Could not point the harness at Autopr's model proxy: ${result.stderr.trim().slice(0, 300)}`,
    });
  }
  const routed = routedClaudeSettings(settings.join("\n"), url, token);
  if (routed !== undefined) yield* sdkCall(id, () => session.sdk.files.write({ [CLAUDE_SETTINGS]: routed }, { mode: 0o600 }));
  return token;
});
