import { Sandboxes } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { resolveThreadBaseBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import {
  loadThread,
  NO_STORE_HEADERS,
  orApiError,
  resolveThreadWorkspace,
  runRoute,
  searchParams,
  threadSandbox,
} from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { openInspectedSandboxRepo } from "#/lib/sandbox-git-server";
import { readThreadDirectory, readThreadFile, readThreadFiles } from "#/lib/thread-files-server";

type ThreadParams = { projectId: string; threadId: string };

const read = Effect.fn("readThreadFilesRoute")(function* (params: ThreadParams) {
  const query = yield* searchParams("path", "directory", "since");
  const { project, thread } = yield* loadThread(params);
  const workspace = yield* resolveThreadWorkspace(thread);
  const { sandboxId } = yield* threadSandbox(thread);

  const body = Effect.gen(function* () {
    if (query.path !== undefined) return yield* readThreadFile(sandboxId, `${workspace.worktreePath}/${query.path}`);
    const sandbox = yield* Sandboxes.use((sandboxes) => sandboxes.inspect(sandboxId));
    const repo = yield* openInspectedSandboxRepo(sandbox, workspace.worktreePath);
    return query.directory !== undefined
      ? yield* readThreadDirectory(repo, query.directory)
      : yield* readThreadFiles(repo, { baseBranch: resolveThreadBaseBranch(thread, project) ?? "", since: query.since });
  });

  return yield* body.pipe(
    Effect.catchReason("SandboxError", "SandboxRuntimeNotStartedError", () => Effect.gen(function* () {
      const convex = yield* ConvexServer;
      yield* convex.action(api.projectActions.refreshDesktopActivity, params);
      yield* convex.action(api.projectActions.getSandboxRuntimeStatus, params).pipe(Effect.ignore);
      return yield* body;
    })),
    Effect.map((result) => Response.json(result, { headers: NO_STORE_HEADERS })),
    orApiError({ status: 502, code: "THREAD_FILES_READ_FAILED", message: "Could not read files from this thread's machine." }),
  );
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/files")({
  server: {
    handlers: { GET: ({ request, params }) => runRoute(request, read(params)) },
  },
});
