import { Sandboxes } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { resolveThreadBaseBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import {
  ApiError,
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
import { isRepoRelativePath, readThreadDirectory, readThreadFile, readThreadFiles } from "#/lib/thread-files-server";

type ThreadParams = { projectId: string; threadId: string };

const wakeMachine = Effect.fn("wakeMachine")(function* (params: ThreadParams) {
  const convex = yield* ConvexServer;
  yield* convex.action(api.projectActions.refreshDesktopActivity, params);
  yield* convex.action(api.projectActions.getSandboxRuntimeStatus, params).pipe(Effect.ignore);
});

const read = Effect.fn("readThreadFilesRoute")(function* (params: ThreadParams) {
  const query = yield* searchParams("path", "directory", "since");
  const requestedPath = query.path ?? query.directory;
  if (requestedPath !== undefined && !isRepoRelativePath(requestedPath)) {
    return yield* new ApiError({ status: 400, code: "INVALID_FILE_PATH", message: "Invalid file path." });
  }
  const { project, thread } = yield* loadThread(params);
  const workspace = yield* resolveThreadWorkspace(thread);
  const { sandboxId } = yield* threadSandbox(thread);

  return yield* Effect.gen(function* () {
    const inspect = Sandboxes.use((sandboxes) => sandboxes.inspect(sandboxId));
    const sandbox = yield* inspect.pipe(
      Effect.catchReason("SandboxError", "SandboxRuntimeNotStartedError", () => Effect.andThen(wakeMachine(params), inspect)),
    );
    const repo = yield* openInspectedSandboxRepo(sandbox, workspace.worktreePath);
    const body = query.path !== undefined
      ? yield* readThreadFile(repo, query.path)
      : query.directory !== undefined
        ? yield* readThreadDirectory(repo, query.directory)
        : yield* readThreadFiles(repo, { baseBranch: resolveThreadBaseBranch(thread, project) ?? "", since: query.since });
    return Response.json(body, { headers: NO_STORE_HEADERS });
  }).pipe(
    Effect.catchTag("ThreadFileUnavailableError", ({ code, message }) =>
      Effect.fail(new ApiError({ status: code === "THREAD_FILE_NOT_FOUND" ? 404 : 422, code, message }))),
    orApiError({ status: 502, code: "THREAD_FILES_READ_FAILED", message: "Could not read files from this thread's machine." }),
  );
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/files")({
  server: {
    handlers: { GET: ({ request, params }) => runRoute(request, read(params)) },
  },
});
