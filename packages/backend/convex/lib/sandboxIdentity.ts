export const AUTOPR_PROJECT_LABEL = "autopr-project-id";

export function autoprSandboxLabels(projectId: string) {
  return {
    [AUTOPR_PROJECT_LABEL]: projectId,
  };
}
