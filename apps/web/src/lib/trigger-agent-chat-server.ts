import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { AGENT_PROVIDERS } from "@autopr/backend/convex/lib/projectSettings";
import { auth } from "@trigger.dev/sdk";
import { chat } from "@trigger.dev/sdk/ai";
import { Effect, Option, Schema } from "effect";

import { createAgentModelOptions } from "#/lib/agent-auth-server";
import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import { flatErrorResponse, loadThread, resolveThreadWorkspace, toApiError } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { resolveThreadModelRequest } from "#/lib/thread-agent-settings";
import {
  AGENT_CHAT_OPERATION_HEADER,
  AGENT_CHAT_TASK_ID,
  type AgentChatClientData,
  type AgentChatClientInput,
  AgentModelRequest,
  agentRunTags,
  agentUserTag,
  buildThreadRunContext,
} from "#/lib/trigger-agent-contract";
import { triggerCall } from "#/lib/trigger-agent-run-server";
import { appendToTriggerSession, toWebResponse, TriggerSessionAppendError } from "#/lib/trigger-session-append";
import { optionalEnv } from "#/lib/workos-client";
import type { agentChatTask } from "#/trigger/agent-chat";

const APPEND_OPERATION = "append";

const SessionOperation = Schema.Union([
  Schema.Struct({ operation: Schema.Literal("start-session"), clientData: Schema.optional(AgentModelRequest) }),
  Schema.Struct({ operation: Schema.Literal("access-token") }),
]);

const isSessionOperation = Schema.is(Schema.Struct({ operation: Schema.Literals(["start-session", "access-token"]) }));

/** Trigger.dev's chat input chunks; fields Autopr does not read are forwarded as they came. */
const passthrough = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);

const ChatInputChunk = Schema.Union([
  passthrough({
    kind: Schema.Literal("message"),
    payload: passthrough({
      chatId: Schema.String,
      trigger: Schema.Literals(["submit-message", "regenerate-message"]),
      metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  }),
  passthrough({ kind: Schema.Literal("stop") }),
]);

const lenient = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(schema).pipe(Schema.catchDecoding(() => Effect.succeedNone));

/** The browser's model preferences in a message's metadata; anything malformed is ignored. */
const RequestedModel = Schema.Struct({
  provider: lenient(Schema.Literals(AGENT_PROVIDERS)),
  model: lenient(Schema.String),
  reasoningEffort: lenient(Schema.String),
});

type AgentUserSettings = { demoRecordingExperimentEnabled?: boolean } | null;

const startAgentChatSession = chat.createStartSessionAction<typeof agentChatTask>(AGENT_CHAT_TASK_ID, {
  triggerConfig: {
    machine: "small-1x",
    maxAttempts: 1,
    idleTimeoutInSeconds: 30,
  },
});

/** `TRIGGER_API_URL`, or Trigger.dev Cloud; it must be HTTPS. */
const triggerApiBaseUrl = Effect.gen(function* () {
  const raw = Option.getOrElse(Option.map(yield* optionalEnv("TRIGGER_API_URL"), (value) => value.trim()), () => "https://api.trigger.dev");
  if (!URL.canParse(raw)) return yield* new TriggerSessionAppendError({ message: "TRIGGER_API_URL must be a valid HTTPS URL." });
  const url = new URL(raw);
  if (url.protocol !== "https:") return yield* new TriggerSessionAppendError({ message: "TRIGGER_API_URL must use HTTPS." });
  url.pathname = url.pathname.replace(/\/$/, "");
  return url;
});

/** The server-owned run context and credential grants a chat turn runs with. */
const createTrustedClientData = Effect.fnUntraced(function* (options: {
  request: Request;
  project: Doc<"projects">;
  thread: Doc<"threads">;
  userSettings: AgentUserSettings;
  requested: AgentChatClientInput;
}) {
  const requestedModel = resolveThreadModelRequest(options.thread, options.requested);
  const [workspace, model, persistenceGrant] = yield* Effect.all([
    resolveThreadWorkspace(options.project.projectId, options.thread),
    createAgentModelOptions(
      options.request,
      requestedModel.provider,
      requestedModel.model,
      requestedModel.reasoningEffort,
      { taskId: AGENT_CHAT_TASK_ID, contextId: `${options.project.projectId}:${options.thread.threadId}` },
    ),
    createAgentPersistenceGrant,
  ], { concurrency: "unbounded" });

  yield* ConvexServer.use((convex) => convex.mutation(api.threads.addAgentSessionPersistenceGrant, {
    threadId: options.thread.threadId,
    tokenHash: persistenceGrant.tokenHash,
  }));

  return {
    ...buildThreadRunContext({ ...options, workspace }),
    persistenceToken: persistenceGrant.token,
    model,
  } satisfies AgentChatClientData;
});

/** The headers an input chunk is forwarded with, or none when the browser sent no Trigger.dev session token. */
function forwardedInputHeaders(request: Request) {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return undefined;

  const headers = new Headers({
    Authorization: authorization,
    "Content-Type": "application/json",
    "x-trigger-source": request.headers.get("x-trigger-source") ?? "sdk",
  });
  const partId = request.headers.get("x-part-id");
  if (partId) headers.set("X-Part-Id", partId);
  return headers;
}

/** Revokes a grant issued for a turn that never reached Trigger.dev; a failed revoke expires on its own. */
const revokeQuietly = (model: AgentChatClientData["model"] | undefined) =>
  model ? Effect.ignore(revokeAgentModelGrant(model)) : Effect.void;

/** Model credential failures keep their own status, so a disconnected provider is a 401. */
export function modelCredentialsErrorResponse(error: unknown) {
  return flatErrorResponse(toApiError(error, {
    status: 500,
    code: "MODEL_CREDENTIALS_FAILED",
    message: "Could not load model credentials.",
  }));
}

/**
 * Forwards a browser input chunk to the thread's Trigger.dev session. A
 * message's metadata is replaced with the server-trusted run context and
 * fresh credential grants; browser claims never reach the agent.
 */
const proxyInputChunk = Effect.fnUntraced(function* (options: {
  request: Request;
  body: unknown;
  project: Doc<"projects">;
  thread: Doc<"threads">;
  userSettings: AgentUserSettings;
}) {
  const parsed = Schema.decodeUnknownOption(ChatInputChunk)(options.body);
  if (Option.isNone(parsed)) return Response.json({ error: "Invalid Trigger.dev chat input." }, { status: 400 });

  const headers = forwardedInputHeaders(options.request);
  if (!headers) return Response.json({ error: "Missing Trigger.dev session token." }, { status: 401 });

  let inputChunk = parsed.value;
  let issuedModel: AgentChatClientData["model"] | undefined;
  if (inputChunk.kind === "message") {
    if (inputChunk.payload.chatId !== options.thread.threadId) {
      return Response.json({ error: "Chat session does not match this thread." }, { status: 409 });
    }
    if (options.project.sandboxStatus !== "ready" || !options.project.sandboxId) {
      return Response.json({ error: "Project sandbox is not ready yet." }, { status: 409 });
    }

    const trusted = yield* createTrustedClientData({
      ...options,
      requested: Schema.decodeUnknownSync(RequestedModel)(inputChunk.payload.metadata ?? {}),
    }).pipe(Effect.result);
    if (trusted._tag === "Failure") return modelCredentialsErrorResponse(trusted.failure);
    issuedModel = trusted.success.model;
    // Identity, project context, persistence grants, and model credential
    // grants are server-owned. Never merge browser claims into this object.
    inputChunk = { ...inputChunk, payload: { ...inputChunk.payload, metadata: trusted.success } };
  }

  const triggerBaseUrl = yield* triggerApiBaseUrl;
  const appendUrl = new URL(
    `${triggerBaseUrl.pathname}/realtime/v1/sessions/${encodeURIComponent(options.thread.threadId)}/in/append`,
    triggerBaseUrl,
  );
  const response = yield* appendToTriggerSession({
    url: appendUrl.toString(),
    trustedOrigin: triggerBaseUrl.origin,
    headers,
    body: JSON.stringify(inputChunk),
    signal: options.request.signal,
  }).pipe(
    Effect.flatMap(toWebResponse),
    Effect.onError(() => revokeQuietly(issuedModel)),
  );
  if (!response.ok) yield* revokeQuietly(issuedModel);
  return response;
});

/** Whether the agent route's request is a Trigger.dev chat session operation rather than a task-run turn. */
export function isAgentChatRequest(request: Request, body: unknown) {
  return request.headers.get(AGENT_CHAT_OPERATION_HEADER) === APPEND_OPERATION || isSessionOperation(body);
}

/** Starts the thread's Trigger.dev chat session, mints its browser token, or forwards an input chunk. */
export const handleAgentChatRequest = Effect.fn("handleAgentChatRequest")(function* (options: {
  request: Request;
  body: unknown;
  projectId: string;
  threadId: string;
}) {
  const [{ project, thread }, userSettings] = yield* Effect.all([
    loadThread(options),
    ConvexServer.use((convex) => convex.query(api.userSettings.get, {})),
  ], { concurrency: "unbounded" });

  if (options.request.headers.get(AGENT_CHAT_OPERATION_HEADER) === APPEND_OPERATION) {
    return yield* proxyInputChunk({ request: options.request, body: options.body, project, thread, userSettings });
  }

  const operation = Schema.decodeUnknownOption(SessionOperation)(options.body);
  if (Option.isNone(operation)) return Response.json({ error: "Invalid agent chat operation." }, { status: 400 });

  if (operation.value.operation === "access-token") {
    return yield* triggerCall(() => auth.createPublicToken({
      scopes: { read: { sessions: options.threadId }, write: { sessions: options.threadId } },
      expirationTime: "1h",
    })).pipe(Effect.match({
      onFailure: (error) => Response.json({ error: error.message || "Could not mint chat token." }, { status: 500 }),
      onSuccess: (publicAccessToken) => Response.json({ publicAccessToken }),
    }));
  }

  if (project.sandboxStatus !== "ready" || !project.sandboxId) {
    return Response.json({ error: "Project sandbox is not ready yet." }, { status: 409 });
  }

  const clientData = yield* createTrustedClientData({
    request: options.request,
    project,
    thread,
    userSettings,
    requested: operation.value.clientData ?? {},
  }).pipe(Effect.result);
  if (clientData._tag === "Failure") return modelCredentialsErrorResponse(clientData.failure);

  return yield* Effect.gen(function* () {
    const session = yield* triggerCall(() => startAgentChatSession({
      chatId: options.threadId,
      clientData: clientData.success,
      triggerConfig: { tags: [...agentRunTags(options), agentUserTag(thread.authorId)] },
      metadata: { projectId: options.projectId, threadId: options.threadId, authorId: thread.authorId },
    }));
    yield* ConvexServer.use((convex) => convex.mutation(api.threads.markAgentSessionCreated, { threadId: options.threadId }));
    return Response.json({ publicAccessToken: session.publicAccessToken });
  }).pipe(Effect.catch((error) => Effect.as(
    revokeQuietly(clientData.success.model),
    Response.json({ error: error.message || "Could not start agent chat." }, { status: 500 }),
  )));
});
