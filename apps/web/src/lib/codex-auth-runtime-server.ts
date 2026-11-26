import { createChatGPTProxyProvider } from "@autopr/chatgpt/ai";
import {
  createChatGPTHandler,
  type RateLimitBucket,
  type StoredSession,
} from "@autopr/chatgpt/server";
import { nanoid } from "nanoid";

import type { AgentTaskId } from "#/lib/trigger-agent-contract";
import { onceUntilRejected, WorkOSVaultStore } from "#/lib/workos-vault-store";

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

/**
 * Trigger.dev retains run payloads and session metadata, so the ChatGPT
 * session cookie must never be placed on a task payload. Instead the web
 * server stores the cookie in a short-lived Vault grant and only the opaque
 * grant id travels to Trigger; the worker redeems it here, inside the run.
 * The TTL covers Trigger's maximum run lifecycle (see AGENT_IDEMPOTENCY_KEY_TTL).
 * Grants are atomically consumed and deleted on redemption, explicitly revoked
 * after task completion or failed startup, and stale grants are deleted if read.
 */
const CODEX_AGENT_GRANT_TTL_MS = 2 * 60 * 60 * 1000;

type CodexAgentGrant = {
  userId: string;
  taskId: AgentTaskId;
  contextId: string;
  sessionCookieHeader: string;
};

const codexAgentGrantStore = new WorkOSVaultStore<CodexAgentGrant>("agent-codex-grant");

export async function createCodexAgentGrant(grant: CodexAgentGrant): Promise<string> {
  const grantId = nanoid(32);
  await codexAgentGrantStore.set(grantId, grant, { ttlMs: CODEX_AGENT_GRANT_TTL_MS });
  return grantId;
}

export function revokeCodexAgentGrant(grantId: string): Promise<void> {
  return codexAgentGrantStore.delete(grantId);
}

export async function resolveCodexAgentGrant(
  grantId: string,
  expected: Pick<CodexAgentGrant, "userId" | "taskId" | "contextId">,
): Promise<CodexAgentGrant> {
  const grant = await codexAgentGrantStore.take(grantId);
  if (!grant) {
    throw new CodexConnectionError(
      "Codex credentials for this run are missing or expired. Send the message again to start a fresh run.",
      401,
    );
  }

  if (
    grant.userId !== expected.userId ||
    grant.taskId !== expected.taskId ||
    grant.contextId !== expected.contextId
  ) {
    throw new CodexConnectionError(
      "Codex credentials do not match this agent run. Send the message again to start a fresh run.",
      401,
    );
  }

  return grant;
}

export type CodexResponsesModelCredentials =
  | { chatgptCookieHeader: string; credentialsGrantId?: never }
  | {
      credentialsGrantId: string;
      credentialsGrantContext: Pick<CodexAgentGrant, "userId" | "taskId" | "contextId">;
      chatgptCookieHeader?: never;
    };

/** Creates a model whose requests run through the ChatGPT handler as the credential's session; a grant is redeemed lazily, once. */
export async function createCodexResponsesModel(
  options: { modelId: string; reasoningEffort: string } & CodexResponsesModelCredentials,
): Promise<CodexResponsesModel> {
  const sessionFetch = onceUntilRejected(async () => {
    const cookieHeader = typeof options.chatgptCookieHeader === "string"
      ? options.chatgptCookieHeader
      : (await resolveCodexAgentGrant(options.credentialsGrantId, options.credentialsGrantContext)).sessionCookieHeader;
    return chatGPTAuth.proxyFetch(authRequestFromCookieHeader(cookieHeader));
  });

  return createChatGPTProxyProvider({
    basePath: chatGPTAuth.basePath,
    fetch: (async (input, init) => (await sessionFetch())(input, init)) as typeof fetch,
    headers: {
      "x-login-with-chatgpt-reasoning-effort": options.reasoningEffort,
    },
  }).responses(options.modelId);
}
