import { createChatGPTProxyProvider } from "@autopr/chatgpt/ai";
import {
  createChatGPTHandler,
  type RateLimitBucket,
  type StoredSession,
  REASONING_EFFORT_HEADER,
} from "@autopr/chatgpt/server";

import type { AgentGrantContext } from "#/lib/trigger-agent-contract";
import { agentGrantStore, onceUntilRejected, WorkOSVaultStore } from "#/lib/workos-vault-store";

export type CodexResponsesModel = ReturnType<
  ReturnType<typeof createChatGPTProxyProvider>["responses"]
>;

export class CodexConnectionError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "CodexConnectionError";
  }
}

function getChatGPTSecret() {
  const secret = process.env.LWC_SECRET ?? process.env.LOGIN_WITH_CHATGPT_SECRET;
  if (!secret && process.env.NODE_ENV === "production") {
    throw new CodexConnectionError("Login with ChatGPT is not configured. Set LWC_SECRET.", 500);
  }

  return secret;
}

function envList(value: string | undefined) {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

const allowedModels = envList(process.env.LWC_ALLOWED_MODELS);

export const chatGPTAuth = createChatGPTHandler({
  clientVersion: process.env.LWC_CLIENT_VERSION?.trim() || undefined,
  secret: getChatGPTSecret(),
  sessionStore: new WorkOSVaultStore<StoredSession>("session"),
  allowedOrigins: envList(process.env.LWC_ALLOWED_ORIGINS),
  responsesProxy: {
    allowedModels: allowedModels.length > 0 ? allowedModels : undefined,
    rateLimit: {
      limit: Number.parseInt(process.env.LWC_RATE_LIMIT_PER_MINUTE ?? "", 10) || undefined,
      store: new WorkOSVaultStore<RateLimitBucket>("responses-rate"),
    },
  },
});

function authRequestFromCookieHeader(cookieHeader: string) {
  return new Request(`http://autopr.local${chatGPTAuth.basePath}/session`, {
    headers: { cookie: cookieHeader },
  });
}

export const codexAgentGrants = agentGrantStore<AgentGrantContext & { sessionCookieHeader: string }>(
  "agent-codex-grant",
  { label: "Codex", rejected: (message) => new CodexConnectionError(message, 401) },
);

export type CodexResponsesModelCredentials =
  | { chatgptCookieHeader: string; credentialsGrantId?: never }
  | {
      credentialsGrantId: string;
      credentialsGrantContext: AgentGrantContext;
      chatgptCookieHeader?: never;
    };

/** Creates a model whose requests run through the ChatGPT handler as the credential's session; a grant is redeemed lazily, once. */
export async function createCodexResponsesModel(
  options: { modelId: string; reasoningEffort: string } & CodexResponsesModelCredentials,
): Promise<CodexResponsesModel> {
  const sessionFetch = onceUntilRejected(async () => {
    const cookieHeader = typeof options.chatgptCookieHeader === "string"
      ? options.chatgptCookieHeader
      : (await codexAgentGrants.take(options.credentialsGrantId, options.credentialsGrantContext)).sessionCookieHeader;
    return chatGPTAuth.proxyFetch(authRequestFromCookieHeader(cookieHeader));
  });

  return createChatGPTProxyProvider({
    basePath: chatGPTAuth.basePath,
    fetch: (async (input, init) => (await sessionFetch())(input, init)) as typeof fetch,
    headers: {
      [REASONING_EFFORT_HEADER]: options.reasoningEffort,
    },
  }).responses(options.modelId);
}
