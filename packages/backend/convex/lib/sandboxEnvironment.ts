export const MAX_ENV_IMPORT_COUNT = 50;
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function sandboxEnvironmentVersion(variables: ReadonlyArray<{ envName: string; updatedAt: number }>) {
  return variables.map(({ envName, updatedAt }) => `${envName}:${updatedAt}`).sort().join(",");
}
