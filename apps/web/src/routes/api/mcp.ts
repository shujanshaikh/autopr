import { createFileRoute } from "@tanstack/react-router";
import { handleMcpMessage } from "@autopr/agent";
import { api } from "@autopr/backend/convex/_generated/api";
import { hashAgentPersistenceToken } from "@autopr/backend/convex/lib/agentPersistence";
import { fetchQuery } from "convex/nextjs";
import { Effect } from "effect";

import { threadMcpTools } from "#/lib/mcp-tools-server";
import { optionalEnv } from "#/lib/workos-client";

const SERVER = { name: "autopr", version: "1.0.0" };

const unauthorized = () => Response.json(
  { jsonrpc: "2.0", id: null, error: { code: -32001, message: "This machine's Autopr token is not valid." } },
  { status: 401 },
);

const handle = (request: Request) => Effect.runPromise(Effect.gen(function* () {
  const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
  if (!token) return unauthorized();
  const url = yield* optionalEnv("VITE_CONVEX_URL");
  if (url._tag === "None") return Response.json({ error: "Convex is not configured." }, { status: 503 });
  const tokenHash = yield* Effect.promise(() => hashAgentPersistenceToken(token));
  const thread = yield* Effect.promise(() => fetchQuery(api.threads.mcpThread, { tokenHash }, { url: url.value }));
  if (!thread) return unauthorized();
  const body: unknown = yield* Effect.promise(() => request.json().catch(() => undefined));
  const tools = threadMcpTools(thread, token);
  const messages = Array.isArray(body) ? body : [body];
  const replies = (yield* Effect.forEach(messages, (message) => handleMcpMessage(message, tools, SERVER), { concurrency: "unbounded" }))
    .filter((reply) => reply !== undefined);
  if (replies.length === 0) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? replies : replies[0]);
}));

const notAllowed = () => new Response(null, { status: 405, headers: { Allow: "POST" } });

export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: {
      POST: ({ request }) => handle(request),
      GET: notAllowed,
      DELETE: notAllowed,
    },
  },
});
