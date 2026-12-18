import type { Doc } from "../_generated/dataModel";

export function projectListRow(project: Doc<"projects">) {
  return {
    projectId: project.projectId,
    repoFullName: project.repoFullName,
    repoOwner: project.repoOwner,
    repoName: project.repoName,
    repoBranch: project.repoBranch,
    defaultBranch: project.defaultBranch,
    currentBranch: project.currentBranch,
    agentSettings: project.agentSettings,
    updatedAt: project.updatedAt,
    lastOpenedAt: project.lastOpenedAt,
  };
}

export type ProjectListRow = ReturnType<typeof projectListRow>;

export function projectRecord(project: Doc<"projects">) {
  return {
    _id: project._id,
    _creationTime: project._creationTime,
    projectId: project.projectId,
    authorId: project.authorId,
    githubUrl: project.githubUrl,
    cloneUrl: project.cloneUrl,
    repoFullName: project.repoFullName,
    repoOwner: project.repoOwner,
    repoName: project.repoName,
    repoBranch: project.repoBranch,
    defaultBranch: project.defaultBranch,
    currentBranch: project.currentBranch,
    sandboxCacheKey: project.sandboxCacheKey,
    sandboxWorkDir: project.sandboxWorkDir,
    sandboxEnvironmentVariables: project.sandboxEnvironmentVariables,
    sandboxEnvironmentRevision: project.sandboxEnvironmentRevision,
    setupSnapshot: project.setupSnapshot,
    agentSettings: project.agentSettings,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    lastOpenedAt: project.lastOpenedAt,
  };
}

export type ProjectRecord = Pick<Doc<"projects">, keyof ReturnType<typeof projectRecord>>;
