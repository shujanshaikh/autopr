import "@tanstack/react-start/server-only";

import {
  keepSandboxAwake,
  projectRepositoryPath,
  readSandboxEnvironment,
  runWorkspaceSetup,
  SANDBOX_HOME,
  Sandboxes,
  shellQuote,
  writeSandboxEnvironment,
} from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { autoprSandboxLabels } from "@autopr/backend/convex/lib/sandboxIdentity";
import { Clock, Effect, Option } from "effect";

import { asServer } from "#/lib/autopilot-server";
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
  if (!project?.sandboxId || project.sandboxStatus !== "ready") return;
  const projectSandboxId = project.sandboxId;

  const path = projectRepositoryPath(project);
  const parent = path.slice(0, path.lastIndexOf("/")) || SANDBOX_HOME;
  const token = Option.getOrUndefined(yield* Effect.option(
    GithubApp.use((app) => app.repositoryTokenForFullName(project.repoFullName)).pipe(Effect.catch(() => currentUserGithubToken)),
  ));

  const built = yield* Effect.scoped(Effect.gen(function* () {
    const builder = yield* Effect.acquireRelease(
      sandboxes.connect({ labels: autoprSandboxLabels(project.projectId) }),
      ({ sandbox }) => sandboxes.delete(sandbox.id).pipe(
        Effect.catch((error) => Effect.logError("Could not delete the setup snapshot builder machine", error)),
      ),
    );
    yield* keepSandboxAwake(builder.sandbox);
    const sandboxId = builder.sandbox.id;
    const capturedAt = yield* Clock.currentTimeMillis;
    const session = { ...builder, workDir: path };
    if ((project.sandboxEnvironmentVariables ?? []).length > 0) {
      const source = yield* sandboxes.connect({ sandboxId: projectSandboxId });
      yield* writeSandboxEnvironment(session, yield* readSandboxEnvironment({ ...source, workDir: SANDBOX_HOME }));
    }
    const repo = yield* openSandboxRepo({ sandboxId, path });
    yield* repo.withGitAuth(token, (env) => repo.git(
      `clone --branch ${shellQuote(request.baseBranch)} --single-branch -- ${shellQuote(project.cloneUrl)} ${shellQuote(path)}`,
      { cwd: parent, env, failureMessage: "Could not clone the repository onto the setup snapshot builder." },
    ));
    const setupHash = yield* setupScriptHash(repo, request.baseBranch);
    const setup = yield* runWorkspaceSetup(session);
    if (setup.status === "failed") {
      yield* Effect.logWarning("Workspace setup failed on the builder machine; not taking a setup snapshot", setup);
      return undefined;
    }
    yield* writeSandboxEnvironment(session, {});
    const snapshotId = yield* sandboxes.snapshot(sandboxId, `autopr-${project.projectId}-${capturedAt.toString(36)}`);
    return { snapshotId, setupHash, createdAt: capturedAt };
  }));
  if (!built) return;

  const discarded = yield* ConvexServer.use((server) => server.mutation(api.projects.recordSetupSnapshot, {
    authorId: request.authorId,
    projectId: project.projectId,
    snapshot: built,
  })).pipe(
    asServer,
    Effect.catch((error) => Effect.logError("Could not record the setup snapshot; leaving it in place", error).pipe(Effect.as(null))),
  );
  if (discarded) {
    yield* sandboxes.deleteSnapshot(discarded.snapshotId).pipe(
      Effect.catch((error) => Effect.logWarning("Could not delete an unused setup snapshot", error)),
    );
  }
});
