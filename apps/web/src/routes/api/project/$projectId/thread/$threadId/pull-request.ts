import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import {
  ApiError,
  flatErrorResponse,
  loadThread,
  nestedErrorResponse,
  readySandbox,
  toApiError,
} from "#/lib/api-route-server";
import { runThreadGitWorkflow } from "#/lib/thread-git-workflow-server";

const requestSchema = z.object({
  title: z.string().trim().min(1).max(180).optional(),
  body: z.string().trim().max(5000).optional(),
  draft: z.boolean().optional(),
  operationId: z.uuid().optional(),
  action: z.enum(["create_pr", "push_create_pr", "commit_push_create_pr"]).optional(),
});

/** Runs a pull-request-creating Git workflow with a caller-written title, body, or draft flag. */
async function POST(request: Request, params: { projectId: string; threadId: string }) {
  const parsed = requestSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return flatErrorResponse(new ApiError(400, "INVALID_PULL_REQUEST", "Invalid pull request details."));
  }

  let context;
  try {
    const loaded = await loadThread(params);
    context = { ...loaded, sandbox: readySandbox(loaded.project) };
  } catch (error) {
    return nestedErrorResponse(toApiError(error, { status: 500, code: "GIT_OPERATION_FAILED", message: "Could not load the thread." }));
  }

  return runThreadGitWorkflow({
    request,
    ...context,
    input: {
      operationId: parsed.data.operationId ?? crypto.randomUUID(),
      action: parsed.data.action ?? "create_pr",
      title: parsed.data.title,
      body: parsed.data.body,
      draft: parsed.data.draft,
    },
  });
}

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/pull-request")({
  server: {
    handlers: { POST: ({ request, params }) => POST(request, params) },
  },
});
