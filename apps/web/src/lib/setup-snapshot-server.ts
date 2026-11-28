import "@tanstack/react-start/server-only";

import { keepSandboxAwake, projectRepositoryPath, runWorkspaceSetup, Sandboxes, sandboxDefaultWorkDir, shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { autoprSandboxLabels } from "@autopr/backend/convex/lib/sandboxIdentity";
import { resolvedSandboxProvider } from "@autopr/config/sandbox-providers";
import { Clock, Effect, Option } from "effect";

import { ConvexServer } from "#/lib/convex-server";
import { currentUserGithubToken, GithubApp } from "#/lib/github-oauth-server";
import { openSandboxRepo } from "#/lib/sandbox-git-server";
import { setupScriptHash } from "#/lib/thread-machine-server";

export interface SetupSnapshotRequest {
  readonly authorId: string;
  readonly organizationId?: string;
  readonly projectId: string;
  readonly baseBranch: string;
}

export const buildSetupSnapshot = Effect.fn("buildSetupSnapshot")(function* (request: SetupSnapshotRequest) {
  const convex = yield* ConvexServer;
  const sandboxes = yield* Sandboxes;
  const project = yield* convex.query(api.projects.get, { projectId: request.projectId });
  if (!project || project.sandboxStatus !== "ready") return;
  const provider = resolvedSandboxProvider(project.sandboxProvider);
  if (!(yield* sandboxes.snapshotCapable(provider))) return;

  const path = projectRepositoryPath(project);
  const parent = path.slice(0, path.lastIndexOf("/")) || sandboxDefaultWorkDir(provider);
  const token = Option.getOrUndefined(yield* Effect.option(
    GithubApp.use((app) => app.repositoryTokenForFullName(project.repoFullName)).pipe(Effect.catch(() => currentUserGithubToken)),
  ));

  const built = yield* Effect.scoped(Effect.gen(function* () {
    const builder = yield* Effect.acquireRelease(
      sandboxes.connect({ provider, labels: autoprSandboxLabels(project.projectId), inheritEnvFrom: project.sandboxId }),
      ({ sandbox }) => sandboxes.delete({ provider, sandboxId: sandbox.id }).pipe(
        Effect.catch((error) => Effect.logError("Could not delete the setup snapshot builder machine", error)),
      ),
    );
    const sandboxId = builder.sandbox.id;
    const repo = yield* openSandboxRepo({ sandboxId, sandboxProvider: provider, path });
    yield* repo.withGitAuth(token, (env) => repo.git(
      `clone --branch ${shellQuote(request.baseBranch)} --single-branch -- ${shellQuote(project.cloneUrl)} ${shellQuote(path)}`,
      { cwd: parent, env, failureMessage: "Could not clone the repository onto the setup snapshot builder." },
    ));
    const setupHash = yield* setupScriptHash(repo, request.baseBranch);
    yield* keepSandboxAwake(builder.sandbox);
    const setup = yield* runWorkspaceSetup({ provider, ...builder, workDir: path });
    if (setup.status === "failed") {
      yield* Effect.logWarning("Workspace setup failed on the builder machine; not taking a setup snapshot", setup);
      return undefined;
    }
    const snapshotId = yield* sandboxes.snapshot({ provider, sandboxId });
    return snapshotId ? { snapshotId, provider, setupHash, createdAt: yield* Clock.currentTimeMillis } : undefined;
  }));
  if (!built) return;

  const discarded = yield* convex.mutation(api.projects.recordSetupSnapshot, { projectId: project.projectId, snapshot: built }).pipe(
    Effect.catch((error) => Effect.logError("Could not record the setup snapshot", error).pipe(Effect.as(built))),
  );
  if (discarded) {
    yield* sandboxes.deleteSnapshot(discarded.provider, discarded.snapshotId).pipe(
      Effect.catch((error) => Effect.logWarning("Could not delete an unused setup snapshot", error)),
    );
  }
});
