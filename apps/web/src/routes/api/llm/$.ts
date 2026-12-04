import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { fetchMutation, fetchQuery } from "convex/nextjs";

import { readHarnessKeys } from "#/lib/harness-keys-server";
import { type LlmProxyPorts, proxyLlmRequest } from "#/lib/llm-proxy-server";
import { ServerRuntime } from "#/lib/server-runtime";

const ports = (url: string): LlmProxyPorts => ({
  lease: (tokenHash) => fetchQuery(api.llmLeases.active, { tokenHash }, { url }),
  key: async (authorId, provider) => (await ServerRuntime.runPromise(readHarnessKeys(authorId)))[provider],
  record: async (tokenHash, usage) => void await fetchMutation(api.llmLeases.recordUsage, { tokenHash, ...usage }, { url }),
  fetch,
});

const unavailable = (message: string) => Response.json({ type: "error", error: { type: "api_error", message } }, { status: 503 });

function handle({ request }: { request: Request }) {
  const url = process.env.VITE_CONVEX_URL?.trim();
  if (!url) return unavailable("Convex is not configured.");
  const route = new URL(request.url).pathname.replace(/^\/api\/llm\/?/, "");
  return proxyLlmRequest(request, route, ports(url)).catch(() => unavailable("Autopr's model proxy could not check this machine's lease."));
}

export const Route = createFileRoute("/api/llm/$")({
  server: {
    handlers: { GET: handle, POST: handle, HEAD: handle },
  },
});
