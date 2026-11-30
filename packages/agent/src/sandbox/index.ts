export { BoatApi, SANDBOX_IDLE_SECONDS, type SandboxStreamSurface } from "./boat";
export {
  DesktopRecording,
  getRecording,
  recordingVideoPath,
  waitForDesktop,
} from "./desktop";
export {
  isProjectEnvName,
  readSandboxEnvironment,
  readSandboxEnvironmentRevision,
  type SandboxEnvironmentValues,
  writeSandboxEnvironment,
} from "./environment";
export {
  ComputerUseNotReadyError,
  SandboxError,
  SandboxNotFound,
  SandboxProviderFailure,
  SandboxRateLimited,
  SandboxRefused,
  SandboxRuntimeNotStartedError,
  SandboxTimeout,
} from "./errors";
export { runSandboxCommand, type SandboxCommandResult } from "./execute";
export {
  githubCredentialHelper,
  installGithubCredentials,
  removeGithubCredentials,
  type SandboxGithubCredentials,
} from "./github-credentials";
export type {
  CreateSandboxOptions,
  SandboxHandle,
  SandboxRuntimeStatus,
  SandboxSession,
  SandboxSessionOptions,
  SandboxStatus,
  SandboxUsage,
  SdkSandboxHandle,
} from "./handle";
export { keepSandboxAwake } from "./keep-awake";
export { discoverSkills } from "../skills";
export { SandboxLayer } from "./layer";
export { Sandboxes, type SandboxConnection } from "./sandboxes";
export { loadSandboxEnv, SANDBOX_ENV_FILE, shellQuote, unloadSandboxEnv } from "./shell";
export { runWorkspaceSetup, type WorkspaceSetup } from "../workspace-setup";
export { projectRepositoryPath, SANDBOX_HOME } from "./repo-path";
