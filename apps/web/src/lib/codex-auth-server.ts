import "@tanstack/react-start/server-only";

import {
  DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_REASONING_EFFORT,
  isCodexReasoningEffortForModel,
  normalizeCodexModelId,
  normalizeCodexModelList,
  selectCodexModel,
} from "@autopr/backend/convex/lib/codexModels";
import { BASE_PATH, ChatGPTHandler } from "@autopr/chatgpt/server";
import { Effect, Option } from "effect";

import {
  codexAgentGrants,
  CodexConnectionError,
  createCodexResponsesModel,
} from "#/lib/codex-auth-runtime-server";
import {
  type CodexPublicSession,
  createStoredCodexSessionLink,
  getCodexSessionCookieHeaders,
  parseStoredCodexSessionLink,
  requestWithChatGPTSession,
  resolveCodexSession,
} from "#/lib/codex-session";
import type { AgentTaskId, CodexAgentModelOptions } from "#/lib/trigger-agent-contract";
import { WorkOSClient, type WorkOSError } from "#/lib/workos-client";
import { WorkOSSession } from "#/lib/workos-session";
import { vaultObjectName } from "#/lib/workos-vault-store";

const missingObject = (error: WorkOSError) => error.status === 404;

/** The vault object linking a WorkOS user to the ChatGPT session they signed in with on any device. */
const loadAccountCodexSessionLink = Effect.fnUntraced(function* (userId: string) {
  const object = yield* WorkOSClient.use((workos) =>
    workos.vault((vault) => vault.readObjectByName(vaultObjectName("account-session", userId)))).pipe(
    Effect.map(Option.some),
    Effect.catchIf(missingObject, () => Effect.succeedNone),
  );
  return Option.flatMap(object, ({ id, value }) =>
    Option.map(Option.fromUndefinedOr(value ? parseStoredCodexSessionLink(value) : undefined), (link) => ({ link, vaultObjectId: id })));
});

const persistAccountCodexSession = Effect.fnUntraced(function* (userId: string, sessionCookieHeader: string) {
  const workos = yield* WorkOSClient;
  const value = JSON.stringify(createStoredCodexSessionLink(sessionCookieHeader));
  const name = vaultObjectName("account-session", userId);
  const readExisting = workos.vault((vault) => vault.readObjectByName(name)).pipe(
    Effect.map(Option.some),
    Effect.catchIf(missingObject, () => Effect.succeedNone),
  );
  const existing = yield* readExisting;
  const existingLink = Option.flatMap(existing, ({ value: stored }) => Option.fromUndefinedOr(stored ? parseStoredCodexSessionLink(stored) : undefined));
  if (Option.isSome(existingLink) && existingLink.value.sessionCookieHeader === sessionCookieHeader) return;

  if (Option.isSome(existing)) {
    yield* workos.vault((vault) => vault.updateObject({ id: existing.value.id, value }));
    return;
  }
  // Another request created the link first: overwrite it with this session.
  yield* workos.vault((vault) => vault.createObject({
    name,
    value,
    context: { app: "autopr", purpose: "login-with-chatgpt-account-session", userId },
  })).pipe(Effect.catchIf((error) => error.status === 409, () =>
    Effect.flatMap(workos.vault((vault) => vault.readObjectByName(name)), (latest) =>
      workos.vault((vault) => vault.updateObject({ id: latest.id, value })))));
});

const getSession = (request: Request) =>
  ChatGPTHandler.use((handler) => handler.getSession(request)).pipe(Effect.map((session): CodexPublicSession => session));

/** The signed-in user's Codex session for `request`, saving a fresh device sign-in as the account's session. */
const resolveAccountCodexSession = Effect.fnUntraced(function* (request: Request) {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const resolved = yield* resolveCodexSession({
    request,
    getSession,
    loadAccountCookieHeader: Effect.map(
      loadAccountCodexSessionLink(auth.user.id),
      (link) => Option.getOrUndefined(Option.map(link, ({ link: { sessionCookieHeader } }) => sessionCookieHeader)),
    ),
  });
  if (resolved?.source === "request" && resolved.session.status === "authenticated") {
    yield* persistAccountCodexSession(auth.user.id, resolved.cookieHeader);
  }
  return { auth, resolved };
});

const handle = (request: Request) => ChatGPTHandler.use((handler) => handler.handle(request));

/** `request` re-addressed to `path` under the ChatGPT handler, without its body or query. */
function rewriteToChatGPTPath(request: Request, path: string, method = request.method) {
  const url = new URL(request.url);
  url.pathname = `${BASE_PATH}${path}`;
  url.search = "";
  return new Request(url, { method, headers: request.headers });
}

/** Signs the device and the account out of ChatGPT and forgets the account's session. */
export const disconnectCodex = Effect.fn("disconnectCodex")(function* (request: Request) {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const accountLink = yield* loadAccountCodexSessionLink(auth.user.id);
  const cookieHeaders = getCodexSessionCookieHeaders(
    request,
    Option.getOrUndefined(Option.map(accountLink, ({ link }) => link.sessionCookieHeader)),
  );

  let response: Response | undefined;
  for (const cookieHeader of cookieHeaders) {
    response = yield* handle(rewriteToChatGPTPath(requestWithChatGPTSession(request, cookieHeader), "/logout", "POST"));
  }
  response ??= yield* handle(rewriteToChatGPTPath(request, "/logout", "POST"));

  if (Option.isSome(accountLink)) {
    yield* WorkOSClient.use((workos) => workos.vault((vault) => vault.deleteObject({ id: accountLink.value.vaultObjectId }))).pipe(
      Effect.catchIf(missingObject, () => Effect.void),
    );
  }
  return response;
});

/** `/api/chatgpt/*`, signed in: every session read falls back to the account's session on a new device. */
export const handleChatGPTAuthRequest = Effect.fn("handleChatGPTAuthRequest")(function* (request: Request) {
  const route = new URL(request.url).pathname.slice(BASE_PATH.length);
  if (route === "/logout") return yield* disconnectCodex(request);
  if (route === "/login") {
    yield* WorkOSSession.use((session) => session.requireAuth);
    return yield* handle(request);
  }

  const { resolved } = yield* resolveAccountCodexSession(request);
  const response = yield* handle(resolved?.request ?? request);
  // A status poll can finish the device login; save it as the account's session right away.
  if (route === "/status" && resolved?.session.status === "pending") yield* resolveAccountCodexSession(request);
  return response;
});

/** Whether Codex is connected for the signed-in user, with the account and its models. */
export const getCodexConnectionStatus = Effect.fn("getCodexConnectionStatus")(function* (request: Request) {
  const { resolved } = yield* resolveAccountCodexSession(request);
  if (!resolved || resolved.session.status !== "authenticated") return { connected: false as const };

  const handler = yield* ChatGPTHandler;
  const models = yield* handler.getModels(resolved.request).pipe(
    Effect.map((available) => normalizeCodexModelList(Option.getOrUndefined(Option.map(available, (list) => [...list])))),
    Effect.catch((error) =>
      Effect.as(Effect.logWarning("Could not load ChatGPT models for the Codex connection status", error), undefined)),
  );
  const { user } = resolved.session;
  return {
    connected: true as const,
    accountId: user?.accountId,
    email: user?.email,
    name: user?.name,
    plan: user?.plan,
    models,
  };
});

const unavailable = (status: number) =>
  new CodexConnectionError({ message: "No ChatGPT models are available for this account.", status });

/** The model, reasoning effort, and session a Codex run of the signed-in user uses. */
const codexAgentModelConfig = Effect.fnUntraced(function* (request: Request, model?: string, reasoningEffort?: string) {
  const { auth, resolved } = yield* resolveAccountCodexSession(request);
  if (!resolved || resolved.session.status !== "authenticated") {
    return yield* new CodexConnectionError({ message: "Connect Codex before starting an AI stream.", status: 401 });
  }

  const handler = yield* ChatGPTHandler;
  const availableModels = normalizeCodexModelList(
    Option.getOrUndefined(Option.map(yield* handler.getModels(resolved.request), (list) => [...list])),
  );
  if (!availableModels || availableModels.length === 0) return yield* unavailable(401);

  const requested = normalizeCodexModelId(model);
  let modelId: string;
  if (requested && availableModels.includes(requested)) {
    modelId = requested;
  } else if (requested && requested !== DEFAULT_CODEX_MODEL) {
    return yield* new CodexConnectionError({ message: "Selected ChatGPT model is not available for this account.", status: 400 });
  } else {
    const fallback = selectCodexModel(availableModels);
    if (!fallback) return yield* unavailable(401);
    modelId = fallback;
  }

  const selectedReasoningEffort = reasoningEffort?.trim() || DEFAULT_CODEX_REASONING_EFFORT;
  if (!isCodexReasoningEffortForModel(modelId, selectedReasoningEffort)) {
    return yield* new CodexConnectionError({ message: "Select a supported reasoning level for this ChatGPT model.", status: 400 });
  }

  return {
    provider: "openai-codex" as const,
    modelId,
    reasoningEffort: selectedReasoningEffort,
    chatgptCookieHeader: resolved.cookieHeader,
    userId: auth.user.id,
  };
});

/** A Codex model for a server-side job of the signed-in user; `disconnectedMessage` replaces the 401 message. */
export const createAuthenticatedCodexResponsesModel = Effect.fn("createAuthenticatedCodexResponsesModel")(function* (options: {
  request: Request;
  modelId?: string;
  reasoningEffort?: string;
  disconnectedMessage?: string;
}) {
  const config = yield* codexAgentModelConfig(options.request, options.modelId, options.reasoningEffort).pipe(
    Effect.catchTag("CodexConnectionError", (error) =>
      Effect.fail(options.disconnectedMessage && error.status === 401
        ? new CodexConnectionError({ message: options.disconnectedMessage, status: error.status })
        : error)),
  );
  return yield* createCodexResponsesModel(config);
});

/**
 * The serializable Codex options for a Trigger.dev agent run. The session
 * cookie is stored in a short-lived WorkOS Vault grant so only the opaque
 * grant id is placed on the retained run payload; the worker redeems it
 * inside the run.
 */
export const createCodexAgentModelOptions = Effect.fn("createCodexAgentModelOptions")(function* <TTaskId extends AgentTaskId>(
  request: Request,
  model: string | undefined,
  reasoningEffort: string | undefined,
  grantContext: { taskId: TTaskId; contextId: string },
) {
  const config = yield* codexAgentModelConfig(request, model, reasoningEffort);
  const credentialsGrantContext = { userId: config.userId, ...grantContext };
  const credentialsGrantId = yield* codexAgentGrants.create({
    ...credentialsGrantContext,
    sessionCookieHeader: config.chatgptCookieHeader,
  });
  return {
    provider: config.provider,
    modelId: config.modelId,
    reasoningEffort: config.reasoningEffort,
    credentialsGrantId,
    credentialsGrantContext,
  } satisfies CodexAgentModelOptions<TTaskId>;
});
