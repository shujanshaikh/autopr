import { Config, Context, Duration, Effect, Layer, Option } from "effect";
import {
  DEFAULT_CLIENT_ID,
  DEFAULT_CLIENT_VERSION,
  DEFAULT_CODEX_BASE_URL,
  DEFAULT_ISSUER,
  DEFAULT_ORIGINATOR,
  DEFAULT_SCOPE,
} from "./constants.ts";

export interface ChatGPTConfigOptions {
  clientId?: string;
  issuer?: string;
  scope?: string;
  codexBaseUrl?: string;
  originator?: string;
  clientVersion?: string;
  requestTimeout?: Duration.Input;
}

export interface ResolvedConfig {
  readonly clientId: string;
  readonly issuer: string;
  readonly scope: string;
  readonly codexBaseUrl: string;
  readonly originator: string;
  readonly clientVersion: string;
  readonly requestTimeout: Duration.Duration;
  readonly tokenUrl: string;
  readonly deviceApiBase: string;
  readonly deviceVerificationUrl: string;
  readonly deviceRedirectUri: string;
}

const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(30);

const stripTrailingSlash = (value: string): string => value.replace(/\/+$/, "");

function resolveTimeout(input: Duration.Input | undefined): Duration.Duration {
  if (input === undefined) return DEFAULT_REQUEST_TIMEOUT;
  return Option.match(Duration.fromInput(input), {
    onNone: () => DEFAULT_REQUEST_TIMEOUT,
    onSome: (duration) =>
      Duration.isFinite(duration) && Duration.isPositive(duration) ? duration : DEFAULT_REQUEST_TIMEOUT,
  });
}

export function resolveConfig(options: ChatGPTConfigOptions = {}): ResolvedConfig {
  const issuer = stripTrailingSlash(options.issuer ?? DEFAULT_ISSUER);
  return {
    clientId: options.clientId ?? DEFAULT_CLIENT_ID,
    issuer,
    scope: options.scope ?? DEFAULT_SCOPE,
    codexBaseUrl: stripTrailingSlash(options.codexBaseUrl ?? DEFAULT_CODEX_BASE_URL),
    originator: options.originator ?? DEFAULT_ORIGINATOR,
    clientVersion: options.clientVersion ?? DEFAULT_CLIENT_VERSION,
    requestTimeout: resolveTimeout(options.requestTimeout),
    tokenUrl: `${issuer}/oauth/token`,
    deviceApiBase: `${issuer}/api/accounts`,
    deviceVerificationUrl: `${issuer}/codex/device`,
    deviceRedirectUri: `${issuer}/deviceauth/callback`,
  };
}

export const ChatGPTConfig = Context.Reference<ResolvedConfig>("@autopr/chatgpt/core/config/ChatGPTConfig", {
  defaultValue: () => resolveConfig(),
});

export const layerChatGPTConfig = (options: ChatGPTConfigOptions): Layer.Layer<never> =>
  Layer.succeed(ChatGPTConfig, resolveConfig(options));

export const layerChatGPTConfigFromEnv: Layer.Layer<never, Config.ConfigError> = Layer.effect(
  ChatGPTConfig,
  Effect.gen(function* () {
    const clientVersion = yield* Config.option(Config.String("LWC_CLIENT_VERSION"));
    return resolveConfig({
      clientVersion: Option.getOrUndefined(Option.filter(Option.map(clientVersion, (v) => v.trim()), (v) => v !== "")),
    });
  }),
);
