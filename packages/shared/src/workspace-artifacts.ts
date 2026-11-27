export const WORKSPACE_ARTIFACTS_DIR = ".autopr/artifacts";

export function threadArtifactsDir(threadId: string) {
  return `${WORKSPACE_ARTIFACTS_DIR}/${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}
