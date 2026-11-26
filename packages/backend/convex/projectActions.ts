"use node";

import * as daytonaSdk from "@daytona/sdk";
import type { Sandbox as DaytonaSandbox } from "@daytona/sdk";
import {
  createSandbox as createProviderSandbox,
  deleteSandbox as deleteProviderSandbox,
  E2B_ENV_MANIFEST,
  ensureComputerUseReady,
  getSdkSandboxStatus,
  recoverComputerUseStream,
  requireNativeSandboxRuntime,
  sandboxDefaultWorkDir,
  sandboxRepositoryDirectoryName,
  sandboxRepositoryPath,
  SdkSandboxRuntime,
  stopSdkSandbox,
  type NativeSandboxRuntime,
  type SandboxRuntime as ProviderSandbox,
} from "@autopr/agent/sandbox";
import { sandboxDomainAllowList } from "@autopr/config/sandbox-network-policy";
import {
  isNativeSandboxProvider,
  resolvedSandboxProvider,
  sandboxProviderLabel,
  type SandboxProvider,
} from "@autopr/config/sandbox-providers";
import { ConvexError, v } from "convex/values";
import { Sandbox as E2BSdkSandbox, Secret as E2BSecret } from "e2b";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, type ActionCtx } from "./_generated/server";
import type { SandboxEnvironment } from "./projects";
import { requireUserId } from "./lib/auth";
import {
  previewWebsocketUrl,
  waitForPreviewRoute,
} from "./lib/daytonaPreview";
import {
  readyTerminalPort,
  sandboxCommandText,
} from "./lib/sandboxCommandOutput";
import {
  AUTOPR_PROJECT_LABEL,
  autoprSandboxName,
  isExpectedAutoprSandbox,
} from "./lib/sandboxIdentity";
import { sandboxRuntimeStatusValidator, type SandboxRuntimeStatus } from "./lib/sandboxProvider";
import {
  assessWorktreeCleanup,
  createThreadFeatureBranch,
  createThreadWorktreePath,
  decideWorktreeProvision,
  parseGitWorktreeList,
  readyThreadWorktree,
  resolveThreadBaseBranch,
  resolveThreadWorkspaceMode,
  threadUsesWorktree,
  workspaceModeValidator,
  type ThreadWorkspaceMode,
} from "./lib/threadWorktree";

const DAYTONA_NOVNC_PORT = 6080;
const DESKTOP_PREVIEW_EXPIRES_SECONDS = 60 * 60;
const TERMINAL_PREVIEW_EXPIRES_SECONDS = 10 * 60;
const TERMINAL_PROCESS_TIMEOUT_MINUTES = 10;
const TERMINAL_PORT_MIN = 30_000;
const TERMINAL_PORT_SPAN = 10_000;
const TERMINAL_PORT_ATTEMPTS = 5;
// Fallback download for sandboxes whose snapshot lacks ttyd. Keep in sync with
// TTYD_VERSION and the checksums in infra/daytona/autopr/Dockerfile.
const TTYD_VERSION = "1.7.7";
const TTYD_SHA256 = {
  aarch64: "b38acadd89d1d396a0f5649aa52c539edbad07f4bc7348b27b4f4b7219dd4165",
  x86_64: "8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55",
} as const;
const SANDBOX_START_TIMEOUT_SECONDS = 120;
const SANDBOX_START_POLL_MS = 1_000;
const DAYTONA_OPERATION_READY_TIMEOUT_MS = 30_000;
const DAYTONA_OPERATION_READY_POLL_MS = 2_000;
const DAYTONA_RATE_LIMIT_RETRY_BASE_MS = 1_000;
const DAYTONA_RATE_LIMIT_RETRY_MAX_MS = 10_000;
const SANDBOX_STARTED_CACHE_MS = 5_000;
const SANDBOX_RUNTIME_STATUS_CACHE_MS = 60_000;
const MAX_ENV_VALUE_LENGTH = 64 * 1024;
const MAX_BULK_ENV_COUNT = 50;
const MAX_BULK_ENV_VALUE_LENGTH = 512 * 1024;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const previewValidator = v.object({
  url: v.string(),
  websocketUrl: v.string(),
  port: v.number(),
  expiresInSeconds: v.number(),
});

interface PreviewResult {
  url: string;
  websocketUrl: string;
  port: number;
  expiresInSeconds: number;
}

interface ThreadWorktreeResult {
  baseBranch: string;
  featureBranch: string;
  worktreePath: string;
  headSha: string;
  upstreamBranch?: string;
}

interface ThreadWorkspaceResult extends ThreadWorktreeResult {
  workspaceMode: ThreadWorkspaceMode;
}

interface ThreadWorktreeProvisioningResult {
  status: "provisioning";
  baseBranch: string;
  featureBranch: string;
  worktreePath: string;
}

interface SandboxRuntimeStatusResult {
  status: SandboxRuntimeStatus;
  rawState?: string;
  checkedAt: number;
}

/** A project sandbox that has finished provisioning. */
type SandboxTarget = { sandboxId: string; sandboxProvider: SandboxProvider };
type EnvironmentEntry = { envName: string; value: string };

const sandboxStartPromises = new Map<string, Promise<DaytonaSandbox>>();
const desktopPreviewPromises = new Map<string, {
  promise: Promise<PreviewResult>;
  recoverStream: boolean;
}>();
const recentlyStartedSandboxes = new Map<string, { sandbox: DaytonaSandbox; expiresAt: number }>();
let daytonaClientCache: {
  apiKey?: string;
  apiUrl?: string;
  client: InstanceType<typeof daytonaSdk.Daytona>;
} | undefined;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong.";
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function runSandboxShell(sandbox: ProviderSandbox, command: string, allowFailure = false) {
  const sessionId = `thread-worktree-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await sandbox.process.createSession(sessionId);

  try {
    const result = await sandbox.process.executeSessionCommand(
      sessionId,
      { command, suppressInputEcho: true },
      120,
    );
    if (!allowFailure && typeof result.exitCode === "number" && result.exitCode !== 0) {
      throw new Error(sandboxCommandText(result) || "Sandbox Git command failed.");
    }
    return result;
  } finally {
    await sandbox.process.deleteSession(sessionId).catch(() => undefined);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function providerWorkDir(provider?: SandboxProvider): string {
  return sandboxDefaultWorkDir(resolvedSandboxProvider(provider));
}

type RepositoryLocation = Pick<Doc<"projects">, "sandboxProvider" | "repoName" | "cloneUrl">;

function defaultRepositoryPath(project: RepositoryLocation) {
  return sandboxRepositoryPath(
    providerWorkDir(project.sandboxProvider),
    sandboxRepositoryDirectoryName({ repoName: project.repoName, repoUrl: project.cloneUrl }),
  );
}

/** The project checkout: the path recorded at provisioning, else the provider's default. */
function projectRepositoryPath(project: RepositoryLocation & Pick<Doc<"projects">, "sandboxWorkDir">) {
  return project.sandboxWorkDir ?? defaultRepositoryPath(project);
}

/** Desktop, previews, and project env vars exist only on Daytona and E2B. */
function requireNativeProvider(provider: SandboxProvider, feature: string) {
  if (!isNativeSandboxProvider(provider)) {
    throw new ConvexError({
      code: "SANDBOX_FEATURE_UNAVAILABLE",
      message: `${sandboxProviderLabel(provider)} sandboxes do not support ${feature}.`,
    });
  }
}

function requireReadySandbox(project: Doc<"projects">): SandboxTarget {
  if (project.sandboxStatus !== "ready" || !project.sandboxId) {
    throw new ConvexError({ code: "PROJECT_NOT_READY" });
  }
  return { sandboxId: project.sandboxId, sandboxProvider: resolvedSandboxProvider(project.sandboxProvider) };
}

function isSandboxNotFoundError(error: unknown) {
  const message = errorMessage(error).toLowerCase();

  return message.includes("not found") || message.includes("404");
}

function isSandboxNetworkNotReadyError(error: unknown) {
  const message = errorMessage(error).toLowerCase();

  return (
    message.includes("failed to resolve container ip") ||
    message.includes("no ip address found") ||
    message.includes("is the sandbox started")
  );
}

function isSandboxStateChangeInProgressError(error: unknown) {
  return errorMessage(error).toLowerCase().includes("state change in progress");
}

function isDaytonaRateLimitError(error: unknown) {
  if (error instanceof Error && error.name === "DaytonaRateLimitError") return true;
  const message = errorMessage(error).toLowerCase();
  if (message.includes("too many requests") || message.includes("throttlerexception")) return true;
  if (!isRecord(error)) return false;
  return error.status === 429
    || error.status === "429"
    || error.statusCode === 429
    || error.statusCode === "429"
    || error.code === 429
    || error.code === "429";
}

function daytonaRateLimitRetryDelay(attempt: number) {
  return Math.min(
    DAYTONA_RATE_LIMIT_RETRY_BASE_MS * 2 ** Math.max(0, attempt),
    DAYTONA_RATE_LIMIT_RETRY_MAX_MS,
  );
}

function createDaytonaClient() {
  const { Daytona } = daytonaSdk;
  const apiKey = process.env.DAYTONA_API_KEY;
  const apiUrl = process.env.DAYTONA_API_URL;
  if (
    daytonaClientCache
    && daytonaClientCache.apiKey === apiKey
    && daytonaClientCache.apiUrl === apiUrl
  ) {
    return daytonaClientCache.client;
  }

  const client = new Daytona({ apiKey, apiUrl });
  daytonaClientCache = { apiKey, apiUrl, client };
  return client;
}

async function secureSandboxNetwork(sandbox: DaytonaSandbox) {
  const domainAllowList = sandboxDomainAllowList(process.env.DAYTONA_DOMAIN_ALLOW_LIST);
  if (sandboxDomainAllowList(sandbox.domainAllowList) === domainAllowList) return sandbox;
  await sandbox.updateNetworkSettings({ domainAllowList });
  sandbox.domainAllowList = domainAllowList;
  return sandbox;
}

function validateSandboxEnvironmentInput(envName: string, value: string) {
  const normalizedEnvName = envName.trim();
  if (!ENV_NAME_PATTERN.test(normalizedEnvName) || normalizedEnvName.length > 128) {
    throw new ConvexError({
      code: "INVALID_ENV_NAME",
      message: "Variable names must start with a letter or underscore and contain only letters, numbers, and underscores.",
    });
  }
  if (!value || value.length > MAX_ENV_VALUE_LENGTH) {
    throw new ConvexError({
      code: "INVALID_ENV_VALUE",
      message: `Environment values must be between 1 and ${MAX_ENV_VALUE_LENGTH.toLocaleString()} characters.`,
    });
  }
  return { envName: normalizedEnvName };
}

function e2bEnvironmentSecretName(projectId: string, envName: string, operationId: string) {
  return `autopr-${projectId}-${envName}-${operationId}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePreviewUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol === "http:") {
    url.protocol = "https:";
  }
  return url.toString().replace(/\/$/, "");
}

async function signedPreview(
  sandbox: NativeSandboxRuntime,
  port: number,
  expiresInSeconds: number,
  websocketRoute: string,
): Promise<PreviewResult> {
  const preview = await sandbox.getSignedPreviewUrl(port, expiresInSeconds);
  const url = normalizePreviewUrl(preview.url);
  return { url, websocketUrl: previewWebsocketUrl(url, websocketRoute), port, expiresInSeconds };
}

function normalizeSandboxRuntimeStatus(state: unknown): SandboxRuntimeStatus {
  if (typeof state !== "string") return "unknown";
  const normalized = state.toLowerCase();
  if (normalized === "started" || normalized === "running") return "started";
  if (normalized === "archived") return "archived";
  if (normalized === "stopped" || normalized === "stopping") return "stopped";
  return "unknown";
}

async function ensureSandboxStartedUncoalesced(sandboxId: string) {
  const daytona = createDaytonaClient();
  const deadline = Date.now() + SANDBOX_START_TIMEOUT_SECONDS * 1000;
  let lastError: unknown;
  let rateLimitAttempt = 0;

  while (Date.now() <= deadline) {
    try {
      const sandbox = await daytona.get(sandboxId);

      if (!sandbox.state || normalizeSandboxRuntimeStatus(sandbox.state) === "started") {
        return secureSandboxNetwork(sandbox);
      }

      const domainAllowList = sandboxDomainAllowList(process.env.DAYTONA_DOMAIN_ALLOW_LIST);
      if (
        domainAllowList
        && sandboxDomainAllowList(sandbox.domainAllowList) !== domainAllowList
      ) {
        throw new Error(
          "Refusing to start a sandbox whose network policy is missing or outdated. Recreate the sandbox to apply the configured domain allow-list before startup.",
        );
      }

      const timeoutSeconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      await sandbox.start(timeoutSeconds);
      return secureSandboxNetwork(sandbox);
    } catch (error) {
      lastError = error;
      if (isSandboxStateChangeInProgressError(error)) {
        await sleep(SANDBOX_START_POLL_MS);
        continue;
      }
      if (isDaytonaRateLimitError(error) && Date.now() < deadline) {
        await sleep(daytonaRateLimitRetryDelay(rateLimitAttempt));
        rateLimitAttempt += 1;
        continue;
      }
      throw error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Sandbox did not become ready before the timeout.");
}

async function ensureSandboxStarted(sandboxId: string): Promise<DaytonaSandbox> {
  const cached = recentlyStartedSandboxes.get(sandboxId);
  if (cached && cached.expiresAt > Date.now()) return cached.sandbox;
  if (cached) recentlyStartedSandboxes.delete(sandboxId);

  const existing = sandboxStartPromises.get(sandboxId);
  if (existing) return await existing;

  const pending = ensureSandboxStartedUncoalesced(sandboxId);
  sandboxStartPromises.set(sandboxId, pending);

  try {
    const sandbox = await pending;
    recentlyStartedSandboxes.set(sandboxId, {
      sandbox,
      expiresAt: Date.now() + SANDBOX_STARTED_CACHE_MS,
    });
    return sandbox;
  } finally {
    if (sandboxStartPromises.get(sandboxId) === pending) {
      sandboxStartPromises.delete(sandboxId);
    }
  }
}

async function runWithStartedSandboxRetry<T>(
  sandboxId: string,
  operation: (sandbox: DaytonaSandbox) => Promise<T>,
): Promise<T> {
  let sandbox = await ensureSandboxStarted(sandboxId);
  const deadline = Date.now() + DAYTONA_OPERATION_READY_TIMEOUT_MS;
  let lastError: unknown;

  while (Date.now() <= deadline) {
    try {
      return await operation(sandbox);
    } catch (error) {
      if (!isSandboxNetworkNotReadyError(error) && !isSandboxStateChangeInProgressError(error)) {
        throw error;
      }
      lastError = error;
      await sleep(DAYTONA_OPERATION_READY_POLL_MS);
      sandbox = await ensureSandboxStarted(sandboxId);
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Sandbox did not become ready for this operation.");
}

async function stopDaytonaSandbox(sandboxId: string) {
  const pendingStart = sandboxStartPromises.get(sandboxId);
  if (pendingStart) await pendingStart.catch(() => undefined);
  const daytona = createDaytonaClient();
  const sandbox = await daytona.get(sandboxId);

  if (sandbox.state && normalizeSandboxRuntimeStatus(sandbox.state) !== "stopped") {
    await sandbox.stop();
  }

  recentlyStartedSandboxes.delete(sandboxId);
}

/** Every E2B resume or pause has to refresh its usage; E2B bills from its own lifecycle events. */
async function syncE2BUsage(ctx: ActionCtx, project: SandboxTarget, running: boolean) {
  if (project.sandboxProvider !== "e2b") return;
  await ctx.runMutation(internal.sandboxCosts.requestE2BUsageSyncInternal, {
    sandboxId: project.sandboxId,
    running,
  });
}

/** Starts (or resumes) the project sandbox for git and terminal work. */
async function startedSandbox(ctx: ActionCtx, project: SandboxTarget): Promise<ProviderSandbox> {
  const { sandboxId, sandboxProvider: provider } = project;
  const sandbox = provider === "daytona"
    ? await ensureSandboxStarted(sandboxId)
    : (await createProviderSandbox({ provider, sandboxId })).runtime;
  await syncE2BUsage(ctx, project, true);
  return sandbox;
}

/**
 * Runs a desktop or preview operation on a started Daytona or E2B sandbox.
 * Daytona retries while the sandbox's network finishes coming up.
 */
async function withNativeSandbox<T>(
  ctx: ActionCtx,
  project: SandboxTarget,
  feature: string,
  operation: (sandbox: NativeSandboxRuntime) => Promise<T>,
): Promise<T> {
  requireNativeProvider(project.sandboxProvider, feature);
  if (project.sandboxProvider === "daytona") return await runWithStartedSandboxRetry(project.sandboxId, operation);
  return await operation(requireNativeSandboxRuntime(await startedSandbox(ctx, project)));
}

async function getProviderSandboxRuntimeStatus(project: SandboxTarget): Promise<SandboxRuntimeStatusResult> {
  const { sandboxId, sandboxProvider: provider } = project;
  if (provider === "daytona") {
    const sandbox = await createDaytonaClient().get(sandboxId);
    const rawState = typeof sandbox.state === "string" ? sandbox.state : undefined;
    return { status: normalizeSandboxRuntimeStatus(rawState), rawState, checkedAt: Date.now() };
  }
  if (provider !== "e2b") {
    const state = await getSdkSandboxStatus(provider, sandboxId);
    return {
      status: state === "running" ? "started" : state === "deleted" ? "unknown" : "stopped",
      rawState: state,
      checkedAt: Date.now(),
    };
  }
  const info = await E2BSdkSandbox.getInfo(sandboxId, { requestTimeoutMs: 120_000 });
  return {
    status: info.state === "running" ? "started" : info.state === "paused" ? "stopped" : "unknown",
    rawState: info.state,
    checkedAt: Date.now(),
  };
}

async function startProviderSandbox(project: SandboxTarget) {
  const { sandboxId, sandboxProvider: provider } = project;
  if (provider === "daytona") {
    await ensureSandboxStarted(sandboxId);
  } else if (provider === "e2b") {
    await E2BSdkSandbox.connect(sandboxId, { timeoutMs: 15 * 60_000, requestTimeoutMs: 120_000 });
  } else {
    await createProviderSandbox({ provider, sandboxId });
  }
}

async function stopProviderSandbox(project: SandboxTarget) {
  const { sandboxId, sandboxProvider: provider } = project;
  if (provider === "daytona") {
    await stopDaytonaSandbox(sandboxId);
  } else if (provider === "e2b") {
    await E2BSdkSandbox.pause(sandboxId, { keepMemory: true, requestTimeoutMs: 120_000 });
  } else {
    await stopSdkSandbox(provider, sandboxId);
  }
}

async function openDesktopPreview(
  ctx: ActionCtx,
  project: SandboxTarget,
  recoverStream: boolean,
): Promise<PreviewResult> {
  return await withNativeSandbox(ctx, project, "the desktop", async (sandbox) => {
    await sandbox.refreshActivity();
    if (recoverStream) {
      await recoverComputerUseStream(sandbox.computerUse, {
        timeoutMs: 20_000,
        probePort: async (port: number) => {
          const result = await sandbox.process.executeCommand(
            `nc -z -w 1 127.0.0.1 ${port}`,
            undefined,
            undefined,
            5,
          );
          return result.exitCode === 0;
        },
      });
    } else {
      await ensureComputerUseReady(sandbox.computerUse, { cacheMs: 0, timeoutMs: 20_000 });
    }

    const preview = await signedPreview(sandbox, DAYTONA_NOVNC_PORT, DESKTOP_PREVIEW_EXPIRES_SECONDS, "/websockify");
    await waitForPreviewRoute(preview.url);
    return preview;
  });
}

async function getDesktopPreviewCoalesced(
  ctx: ActionCtx,
  project: SandboxTarget,
  recoverStream: boolean,
): Promise<PreviewResult> {
  const existing = desktopPreviewPromises.get(project.sandboxId);
  if (existing) {
    if (existing.recoverStream || !recoverStream) return await existing.promise;

    // A recovery must run after an in-flight open rather than racing it. All
    // callers waiting here will coalesce onto the first recovery that starts.
    await existing.promise.catch(() => undefined);
    return getDesktopPreviewCoalesced(ctx, project, true);
  }

  const pending = openDesktopPreview(ctx, project, recoverStream);
  desktopPreviewPromises.set(project.sandboxId, { promise: pending, recoverStream });
  try {
    return await pending;
  } finally {
    if (desktopPreviewPromises.get(project.sandboxId)?.promise === pending) {
      desktopPreviewPromises.delete(project.sandboxId);
    }
  }
}

async function startIsolatedTerminalPreview(
  sandbox: ProviderSandbox,
  workDir: string,
  loopbackOnly = false,
) {
  let lastError: unknown;

  for (let attempt = 0; attempt < TERMINAL_PORT_ATTEMPTS; attempt += 1) {
    const port = TERMINAL_PORT_MIN + Math.floor(Math.random() * TERMINAL_PORT_SPAN);
    const result = await sandbox.process.executeCommand(
      `set -eu
test -d ${shellQuote(workDir)}
command -v timeout >/dev/null
ttyd_path="$(command -v ttyd || true)"
if [ -z "$ttyd_path" ]; then
  architecture="$(uname -m)"
  case "$architecture" in
    aarch64|x86_64) ;;
    *) printf 'Unsupported ttyd architecture: %s\\n' "$architecture" >&2; exit 1 ;;
  esac
  ttyd_path="$HOME/.local/bin/ttyd"
  if [ ! -x "$ttyd_path" ]; then
    mkdir -p "$HOME/.local/bin"
    ttyd_download="$(mktemp "$HOME/.local/bin/.ttyd.XXXXXX")"
    trap 'rm -f "$ttyd_download"' EXIT
    curl -fsSL \
      "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.$architecture" \
      -o "$ttyd_download"
    case "$architecture" in
      aarch64) ttyd_checksum=${TTYD_SHA256.aarch64} ;;
      x86_64) ttyd_checksum=${TTYD_SHA256.x86_64} ;;
    esac
    printf '%s  %s\\n' "$ttyd_checksum" "$ttyd_download" | sha256sum -c - >/dev/null
    chmod 0755 "$ttyd_download"
    mv "$ttyd_download" "$ttyd_path"
    trap - EXIT
  fi
fi
shell_path="\${SHELL:-}"
if [ -z "$shell_path" ] || [ ! -x "$shell_path" ]; then
  shell_path="$(command -v bash || command -v sh)"
fi
if curl --silent --output /dev/null --max-time 1 "http://127.0.0.1:${port}/"; then
  exit 42
fi
terminal_log="/tmp/autopr-terminal-${port}.log"
nohup timeout ${TERMINAL_PROCESS_TIMEOUT_MINUTES}m "$ttyd_path" \
  --port ${port} \
${loopbackOnly ? "  --interface lo \\\n" : ""}  --writable \
  --once \
  --cwd ${shellQuote(workDir)} \
  "$shell_path" -l \
  </dev/null >"$terminal_log" 2>&1 &
terminal_pid=$!
for readiness_attempt in $(seq 1 50); do
  if curl --silent --output /dev/null --max-time 1 "http://127.0.0.1:${port}/"; then
    printf 'AUTOPR_TERMINAL_PORT=%s\\n' ${port}
    exit 0
  fi
  if ! kill -0 "$terminal_pid" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
kill "$terminal_pid" >/dev/null 2>&1 || true
cat "$terminal_log" >&2 || true
exit 1`,
      "/",
      undefined,
      20,
    );

    const readyPort = readyTerminalPort(result, port);
    if (readyPort !== undefined) return readyPort;

    if (result.exitCode !== 42) {
      lastError = new Error(sandboxCommandText(result) || "Could not start the isolated terminal.");
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Could not allocate an isolated terminal port.");
}

async function openTerminalPreview(
  ctx: ActionCtx,
  project: SandboxTarget,
  workDir: string,
): Promise<PreviewResult> {
  return await withNativeSandbox(ctx, project, "terminal previews", async (sandbox) => {
    const port = await startIsolatedTerminalPreview(sandbox, workDir, project.sandboxProvider === "e2b");
    return await signedPreview(sandbox, port, TERMINAL_PREVIEW_EXPIRES_SECONDS, "/ws");
  });
}

async function readThreadWorktreeState(
  sandbox: ProviderSandbox,
  repositoryPath: string,
  featureBranch: string,
) {
  const quotedRepositoryPath = shellQuote(repositoryPath);
  await runSandboxShell(sandbox, `git -C ${quotedRepositoryPath} worktree prune`);
  const list = sandboxCommandText(
    await runSandboxShell(sandbox, `git -C ${quotedRepositoryPath} worktree list --porcelain`),
  );
  const branchCheck = await runSandboxShell(
    sandbox,
    `git -C ${quotedRepositoryPath} show-ref --verify --quiet ${shellQuote(`refs/heads/${featureBranch}`)}`,
    true,
  );

  return {
    entries: parseGitWorktreeList(list),
    branchExists: branchCheck.exitCode === 0,
  };
}

async function readUpstreamBranch(sandbox: ProviderSandbox, quotedPath: string) {
  const upstreamResult = await runSandboxShell(
    sandbox,
    `git -C ${quotedPath} rev-parse --abbrev-ref --symbolic-full-name '@{upstream}'`,
    true,
  );
  return upstreamResult.exitCode === 0
    ? sandboxCommandText(upstreamResult) || undefined
    : undefined;
}

async function provisionThreadWorktree(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  threadId: string,
): Promise<ThreadWorktreeResult | ThreadWorktreeProvisioningResult> {
  const { project, thread } = await ctx.runQuery(internal.threads.getWorktreeContextInternal, {
    authorId,
    projectId,
    threadId,
  });

  if (!threadUsesWorktree(thread)) {
    throw new ConvexError({ code: "THREAD_WORKTREE_NOT_ENABLED" });
  }

  const target = requireReadySandbox(project);
  const ready = readyThreadWorktree(thread);
  if (ready) return ready;

  const repositoryPath = projectRepositoryPath(project);
  const baseBranch = resolveThreadBaseBranch(thread, project);
  if (!baseBranch) {
    throw new ConvexError({ code: "THREAD_BASE_BRANCH_UNKNOWN" });
  }
  const featureBranch = thread.featureBranch ?? createThreadFeatureBranch(thread.title, thread.threadId);
  const expectedWorktreePath = createThreadWorktreePath(
    repositoryPath,
    project.repoName,
    thread.threadId,
  );
  const worktreePath = thread.worktreePath ?? expectedWorktreePath;
  if (worktreePath !== expectedWorktreePath) {
    throw new ConvexError({ code: "THREAD_WORKTREE_PATH_UNSAFE" });
  }

  const attemptId = `worktree:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 12)}`;
  const reservation = await ctx.runMutation(internal.threads.reserveWorktreeInternal, {
    authorId,
    threadId,
    baseBranch,
    featureBranch,
    worktreePath,
    attemptId,
  });

  if (!reservation.acquired) {
    return { status: "provisioning", baseBranch, featureBranch, worktreePath };
  }

  try {
    const sandbox = await startedSandbox(ctx, target);
    let state = await readThreadWorktreeState(sandbox, repositoryPath, featureBranch);
    let decision = decideWorktreeProvision({
      entries: state.entries,
      desiredPath: worktreePath,
      featureBranch,
      branchExists: state.branchExists,
    });

    if (decision.kind === "conflict") {
      throw new Error(decision.message);
    }

    if (decision.kind !== "ready") {
      const pathCheck = await runSandboxShell(sandbox, `test -e ${shellQuote(worktreePath)}`, true);
      if (pathCheck.exitCode === 0) {
        throw new Error(`The thread worktree path already exists but is not registered with Git: ${worktreePath}`);
      }

      await runSandboxShell(sandbox, `mkdir -p ${shellQuote(worktreePath.slice(0, worktreePath.lastIndexOf("/")))}`);
      const quotedRepositoryPath = shellQuote(repositoryPath);
      const creationPoint = thread.githubPullRequestHeadSha ?? baseBranch;
      if (decision.kind === "create-branch-and-worktree" && thread.githubPullRequestHeadSha) {
        const objectCheck = await runSandboxShell(
          sandbox,
          `git -C ${quotedRepositoryPath} cat-file -e ${shellQuote(`${thread.githubPullRequestHeadSha}^{commit}`)}`,
          true,
        );
        if (objectCheck.exitCode !== 0) {
          throw new Error("The pull request commit is no longer available locally. Re-open the PR from GitHub to fetch it again.");
        }
      }
      const addCommand = decision.kind === "create-from-existing-branch"
        ? `git -C ${quotedRepositoryPath} worktree add ${shellQuote(worktreePath)} ${shellQuote(featureBranch)}`
        : `git -C ${quotedRepositoryPath} worktree add -b ${shellQuote(featureBranch)} ${shellQuote(worktreePath)} ${shellQuote(creationPoint)}`;

      try {
        await runSandboxShell(sandbox, addCommand);
      } catch (error) {
        // Concurrent retries can race after both inspect the same state. Re-read
        // Git's authoritative worktree registry before deciding the retry failed.
        state = await readThreadWorktreeState(sandbox, repositoryPath, featureBranch);
        decision = decideWorktreeProvision({
          entries: state.entries,
          desiredPath: worktreePath,
          featureBranch,
          branchExists: state.branchExists,
        });
        if (decision.kind !== "ready") throw error;
      }
    }

    const quotedWorktreePath = shellQuote(worktreePath);
    const headSha = sandboxCommandText(
      await runSandboxShell(sandbox, `git -C ${quotedWorktreePath} rev-parse HEAD`),
    );
    const upstreamBranch = await readUpstreamBranch(sandbox, quotedWorktreePath);

    const markedReady = await ctx.runMutation(internal.threads.markWorktreeReadyInternal, {
      authorId,
      threadId,
      attemptId,
      worktreePath,
      headSha,
      upstreamBranch,
    });
    if (!markedReady) {
      throw new Error("A newer worktree provisioning attempt replaced this one.");
    }

    return { baseBranch, featureBranch, worktreePath, headSha, upstreamBranch };
  } catch (error) {
    await ctx.runMutation(internal.threads.markWorktreeFailedInternal, {
      authorId,
      threadId,
      attemptId,
      error: errorMessage(error),
    }).catch((markError: unknown) => {
      // The reservation expires on its own; report the provisioning failure instead.
      console.warn("Failed to mark the thread worktree as failed", markError);
    });
    throw new ConvexError({
      code: "THREAD_WORKTREE_PROVISION_FAILED",
      message: errorMessage(error),
    });
  }
}

/** Provisions the thread's worktree, or fails while another attempt is still provisioning it. */
async function requireProvisionedWorktree(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  threadId: string,
) {
  const provisioned = await provisionThreadWorktree(ctx, authorId, projectId, threadId);
  if ("status" in provisioned) {
    throw new ConvexError({
      code: "THREAD_WORKTREE_PROVISIONING",
      message: "The thread workspace is still being prepared. Try again shortly.",
    });
  }
  return provisioned;
}

async function resolveThreadWorkspaceForAuthor(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  threadId: string,
): Promise<ThreadWorkspaceResult> {
  const { project, thread } = await ctx.runQuery(internal.threads.getWorktreeContextInternal, {
    authorId,
    projectId,
    threadId,
  });
  const workspaceMode = resolveThreadWorkspaceMode(thread);

  if (workspaceMode === "worktree") {
    return {
      workspaceMode,
      ...await requireProvisionedWorktree(ctx, authorId, projectId, threadId),
    };
  }

  const target = requireReadySandbox(project);
  const repositoryPath = projectRepositoryPath(project);
  const sandbox = await startedSandbox(ctx, target);
  const quotedRepositoryPath = shellQuote(repositoryPath);
  const featureBranch = sandboxCommandText(
    await runSandboxShell(sandbox, `git -C ${quotedRepositoryPath} branch --show-current`),
  );
  if (!featureBranch) {
    throw new ConvexError({
      code: "PROJECT_CHECKOUT_DETACHED",
      message: "The project checkout is detached. Check out a branch before running this thread.",
    });
  }

  const headSha = sandboxCommandText(
    await runSandboxShell(sandbox, `git -C ${quotedRepositoryPath} rev-parse HEAD`),
  );
  const upstreamBranch = await readUpstreamBranch(sandbox, quotedRepositoryPath);

  return {
    workspaceMode,
    // A checkout thread works on whatever branch the shared checkout is on, so
    // it targets the repository default rather than the branch it started from.
    baseBranch: project.defaultBranch ?? thread.baseBranch ?? featureBranch,
    featureBranch,
    worktreePath: repositoryPath,
    headSha,
    upstreamBranch,
  };
}

export const resolveThreadWorkspace = action({
  args: { projectId: v.string(), threadId: v.string() },
  returns: v.object({
    workspaceMode: workspaceModeValidator,
    baseBranch: v.string(),
    featureBranch: v.string(),
    worktreePath: v.string(),
    headSha: v.string(),
    upstreamBranch: v.optional(v.string()),
  }),
  handler: async (ctx, args): Promise<ThreadWorkspaceResult> => {
    return await resolveThreadWorkspaceForAuthor(
      ctx,
      await requireUserId(ctx),
      args.projectId,
      args.threadId,
    );
  },
});

/** Removes a clean thread worktree. The feature branch stays: it can hold commits never pushed. */
async function cleanupThreadWorktreeForAuthor(
  ctx: ActionCtx,
  authorId: string,
  args: { projectId: string; threadId: string },
): Promise<{ removed: boolean; branchPreserved: true }> {
  const { project, thread } = await ctx.runQuery(internal.threads.getWorktreeContextInternal, {
    authorId,
    projectId: args.projectId,
    threadId: args.threadId,
  });
  const markCleaned = () => ctx.runMutation(internal.threads.markWorktreeCleanedInternal, {
    authorId,
    threadId: args.threadId,
  });

  if (!threadUsesWorktree(thread)) {
    return { removed: false, branchPreserved: true };
  }

  if (!thread.worktreePath || !project.sandboxId) {
    await markCleaned();
    return { removed: false, branchPreserved: true };
  }

  const sandbox = await startedSandbox(ctx, {
    sandboxId: project.sandboxId,
    sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
  });
  const repositoryPath = projectRepositoryPath(project);
  const expectedWorktreePath = createThreadWorktreePath(
    repositoryPath,
    project.repoName,
    thread.threadId,
  );
  if (thread.worktreePath !== expectedWorktreePath) {
    throw new ConvexError({ code: "THREAD_WORKTREE_PATH_UNSAFE" });
  }
  const state = await readThreadWorktreeState(
    sandbox,
    repositoryPath,
    thread.featureBranch ?? "",
  );
  const registered = state.entries.find((entry) => entry.path === thread.worktreePath);

  if (!registered) {
    await markCleaned();
    return { removed: false, branchPreserved: true };
  }

  const status = sandboxCommandText(
    await runSandboxShell(sandbox, `git -C ${shellQuote(thread.worktreePath)} status --porcelain`),
  );
  const cleanup = assessWorktreeCleanup(status);
  if (!cleanup.canRemoveWorktree) {
    throw new ConvexError({ code: "THREAD_WORKTREE_DIRTY", message: cleanup.reason });
  }

  await runSandboxShell(
    sandbox,
    `git -C ${shellQuote(repositoryPath)} worktree remove ${shellQuote(thread.worktreePath)}`,
  );
  await markCleaned();
  return { removed: true, branchPreserved: true };
}

export const removeThreadWithWorktree = action({
  args: { projectId: v.string(), threadId: v.string() },
  returns: v.object({ projectId: v.string(), threadId: v.string(), branchPreserved: v.literal(true) }),
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const cleanup = await cleanupThreadWorktreeForAuthor(ctx, authorId, args);
    await ctx.runMutation(internal.threads.removeInternal, {
      authorId,
      threadId: args.threadId,
    });
    return {
      projectId: args.projectId,
      threadId: args.threadId,
      branchPreserved: cleanup.branchPreserved,
    };
  },
});

async function getDesktopSandbox(ctx: ActionCtx, projectId: string) {
  const authorId = await requireUserId(ctx);
  const project = await ctx.runQuery(internal.projects.getDesktopSandboxInternal, { authorId, projectId });
  return { authorId, project };
}

export const getSandboxRuntimeStatus = action({
  args: {
    projectId: v.string(),
    forceRefresh: v.optional(v.boolean()),
  },
  returns: v.object({
    status: sandboxRuntimeStatusValidator,
    rawState: v.optional(v.string()),
    checkedAt: v.number(),
  }),
  handler: async (ctx, args): Promise<SandboxRuntimeStatusResult> => {
    const { authorId, project } = await getDesktopSandbox(ctx, args.projectId);

    const now = Date.now();
    if (
      !args.forceRefresh &&
      project.sandboxRuntimeStatus &&
      project.sandboxRuntimeCheckedAt &&
      now - project.sandboxRuntimeCheckedAt < SANDBOX_RUNTIME_STATUS_CACHE_MS
    ) {
      return {
        status: project.sandboxRuntimeStatus,
        checkedAt: project.sandboxRuntimeCheckedAt,
      };
    }

    try {
      const status = await getProviderSandboxRuntimeStatus(project);
      await ctx.runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
        authorId,
        projectId: args.projectId,
        sandboxRuntimeStatus: status.status,
      });
      return status;
    } catch (error) {
      throw new ConvexError({
        code: "SANDBOX_STATUS_FAILED",
        message: errorMessage(error),
      });
    }
  },
});

export const startSandbox = action({
  args: {
    projectId: v.string(),
  },
  returns: v.object({
    status: sandboxRuntimeStatusValidator,
  }),
  handler: async (ctx, args): Promise<{ status: SandboxRuntimeStatus }> => {
    const { authorId, project } = await getDesktopSandbox(ctx, args.projectId);

    try {
      await startProviderSandbox(project);
      await syncE2BUsage(ctx, project, true);
      await ctx.runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
        authorId,
        projectId: args.projectId,
        sandboxRuntimeStatus: "started",
      });
      await ctx.runMutation(internal.threads.invalidateProjectGitStatusesInternal, {
        authorId,
        projectId: args.projectId,
        reason: "sandbox_reconnect",
      });
      return { status: "started" };
    } catch (error) {
      if (error instanceof ConvexError) throw error;
      throw new ConvexError({
        code: "SANDBOX_START_FAILED",
        message: errorMessage(error),
      });
    }
  },
});

export const stopSandbox = action({
  args: {
    projectId: v.string(),
  },
  returns: v.object({
    status: v.literal("stopped"),
  }),
  handler: async (ctx, args): Promise<{ status: "stopped" }> => {
    const { authorId, project } = await getDesktopSandbox(ctx, args.projectId);

    try {
      await stopProviderSandbox(project);
      await syncE2BUsage(ctx, project, false);
      await ctx.runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
        authorId,
        projectId: args.projectId,
        sandboxRuntimeStatus: "stopped",
      });
      return { status: "stopped" };
    } catch (error) {
      throw new ConvexError({
        code: "SANDBOX_STOP_FAILED",
        message: errorMessage(error),
      });
    }
  },
});

export const getDesktopPreview = action({
  args: {
    projectId: v.string(),
    recoverStream: v.optional(v.boolean()),
  },
  returns: previewValidator,
  handler: async (ctx, args): Promise<PreviewResult> => {
    const { authorId, project } = await getDesktopSandbox(ctx, args.projectId);

    try {
      const preview = await getDesktopPreviewCoalesced(ctx, project, args.recoverStream === true);
      await ctx.runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
        authorId,
        projectId: args.projectId,
        sandboxRuntimeStatus: "started",
      });
      return preview;
    } catch (error) {
      if (error instanceof ConvexError) throw error;
      throw new ConvexError({
        code: "SANDBOX_DESKTOP_FAILED",
        message: errorMessage(error),
      });
    }
  },
});

export const refreshDesktopActivity = action({
  args: {
    projectId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { project } = await getDesktopSandbox(ctx, args.projectId);

    try {
      await withNativeSandbox(ctx, project, "the desktop", (sandbox) => sandbox.refreshActivity());
      return null;
    } catch (error) {
      if (error instanceof ConvexError) throw error;
      throw new ConvexError({
        code: "SANDBOX_DESKTOP_ACTIVITY_FAILED",
        message: errorMessage(error),
      });
    }
  },
});

export const getTerminalPreview = action({
  args: {
    projectId: v.string(),
    threadId: v.optional(v.string()),
  },
  returns: previewValidator,
  handler: async (ctx, args): Promise<PreviewResult> => {
    const { authorId, project } = await getDesktopSandbox(ctx, args.projectId);
    // Reject before resolving the worktree, which would resume the sandbox.
    requireNativeProvider(project.sandboxProvider, "terminal previews");

    try {
      const workDir = args.threadId
        ? await resolveThreadTerminalWorkingDirectory(ctx, authorId, args.projectId, args.threadId)
        : project.sandboxWorkDir;
      const preview = await openTerminalPreview(
        ctx,
        project,
        workDir ?? providerWorkDir(project.sandboxProvider),
      );
      await ctx.runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
        authorId,
        projectId: args.projectId,
        sandboxRuntimeStatus: "started",
      });
      return preview;
    } catch (error) {
      throw new ConvexError({
        code: "SANDBOX_TERMINAL_FAILED",
        message: errorMessage(error),
      });
    }
  },
});

/** A thread's terminal opens in its worktree, or in the shared checkout for checkout threads. */
async function resolveThreadTerminalWorkingDirectory(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  threadId: string,
) {
  const { project, thread } = await ctx.runQuery(internal.threads.getWorktreeContextInternal, {
    authorId,
    projectId,
    threadId,
  });

  if (!threadUsesWorktree(thread)) return projectRepositoryPath(project);
  return (await requireProvisionedWorktree(ctx, authorId, projectId, threadId)).worktreePath;
}

/**
 * Runs an E2B environment update under the project's environment lock. E2B
 * reads secrets through a manifest file inside the sandbox, so concurrent
 * updates would overwrite each other's manifest.
 */
async function withE2BEnvironmentLock<T>(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  update: (lock: EnvironmentLock) => Promise<T>,
): Promise<T> {
  const lockArgs = { authorId, projectId, operationId: crypto.randomUUID() };
  const project = await ctx.runMutation(internal.projects.acquireSandboxEnvironmentUpdateInternal, lockArgs);
  try {
    return await update({
      project,
      operationId: lockArgs.operationId,
      renew: () => ctx.runMutation(internal.projects.renewSandboxEnvironmentUpdateInternal, lockArgs),
    });
  } finally {
    await ctx.runMutation(internal.projects.releaseSandboxEnvironmentUpdateInternal, lockArgs)
      .catch((error: unknown) => {
        // The lock expires on its own after ten minutes.
        console.warn("Failed to release the sandbox environment lock", error);
      });
  }
}

type EnvironmentLock = {
  /** The project's environment as of acquiring the lock. */
  project: SandboxEnvironment;
  operationId: string;
  /** Extends the lock; false once a newer update has replaced it. */
  renew: () => Promise<boolean>;
};

async function requireEnvironmentLock(lock: EnvironmentLock) {
  if (!await lock.renew()) {
    throw new ConvexError({ code: "SANDBOX_ENVIRONMENT_UPDATE_LOCK_LOST" });
  }
}

/**
 * Rewrites the E2B secret manifest. The lock is renewed after the sandbox
 * resumes and right before the write, because a resume can outlast it.
 * Returns false, without writing, once the lock is lost.
 */
async function writeE2BManifest(
  lock: EnvironmentLock,
  secrets: Array<{ envName: string; secretName: string }>,
  beforeWrite?: () => Promise<unknown>,
) {
  const sandbox = await createProviderSandbox({ provider: "e2b", sandboxId: lock.project.sandboxId });
  if (!await lock.renew()) return false;
  await beforeWrite?.();
  await sandbox.files.write(
    E2B_ENV_MANIFEST,
    JSON.stringify(Object.fromEntries(secrets.map((secret) => [secret.envName, secret.secretName]))),
  );
  return true;
}

function rejectionReasons(results: PromiseSettledResult<unknown>[]) {
  return results
    .filter((result): result is PromiseRejectedResult => result.status === "rejected")
    .map((result) => result.reason);
}

async function importE2BEnvironment(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  entries: EnvironmentEntry[],
) {
  const importedNames = new Set(entries.map((entry) => entry.envName));
  return await withE2BEnvironmentLock(ctx, authorId, projectId, async (lock) => {
    type CreatedSecret = Awaited<ReturnType<typeof E2BSecret.create>>;
    const createdSecrets: CreatedSecret[] = [];
    let manifestUpdated = false;
    let committed = false;
    try {
      const now = Date.now();
      const created = await Promise.allSettled(entries.map(async (entry) => {
        const secret = await E2BSecret.create(
          e2bEnvironmentSecretName(projectId, entry.envName, lock.operationId),
          entry.value,
          { metadata: { autoprProjectId: projectId, envName: entry.envName } },
        );
        createdSecrets.push(secret);
        return {
          envName: entry.envName,
          secretId: secret.secretId,
          secretName: secret.name,
          hosts: [] as string[],
          updatedAt: now,
        };
      }));
      // Wait for every create before rolling back, including successes that arrive after a failure.
      const failedCreation = created.find((result) => result.status === "rejected");
      if (failedCreation) throw failedCreation.reason;
      const updatedSecrets = created.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      const allSecrets = [
        ...lock.project.sandboxSecrets.filter((secret) => !importedNames.has(secret.envName)),
        ...updatedSecrets,
      ];
      if (!await writeE2BManifest(lock, allSecrets)) {
        throw new ConvexError({ code: "SANDBOX_ENVIRONMENT_UPDATE_LOCK_LOST" });
      }
      manifestUpdated = true;
      await requireEnvironmentLock(lock);
      await ctx.runMutation(internal.projects.upsertSandboxSecretsInternal, {
        authorId,
        projectId,
        operationId: lock.operationId,
        secrets: updatedSecrets,
      });
      committed = true;
      const replaced = await Promise.allSettled(
        lock.project.sandboxSecrets
          .filter((secret) => importedNames.has(secret.envName))
          .map((secret) => E2BSecret.destroy(secret.secretId)),
      );
      for (const reason of rejectionReasons(replaced)) {
        console.warn("Failed to delete a replaced E2B secret", reason);
      }
      return { importedCount: entries.length, restarted: false };
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      if (!committed) {
        if (manifestUpdated) {
          try {
            await writeE2BManifest(lock, lock.project.sandboxSecrets);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }
        rollbackErrors.push(...rejectionReasons(await Promise.allSettled(
          createdSecrets.map((secret) => E2BSecret.destroy(secret.secretId)),
        )));
      }
      const failure = rollbackErrors.length > 0
        ? new AggregateError([error, ...rollbackErrors], "E2B environment import and rollback failed.")
        : error;
      throw new ConvexError({
        code: "SANDBOX_ENV_UPDATE_FAILED",
        message: errorMessage(failure),
      });
    }
  });
}

async function importDaytonaEnvironment(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  project: SandboxEnvironment,
  entries: EnvironmentEntry[],
) {
  const importedNames = new Set(entries.map((entry) => entry.envName));
  // Variables used to be stored as Daytona secrets; an import replaces them.
  const legacySecretsToReplace = project.sandboxSecrets.filter((secret) => importedNames.has(secret.envName));
  let environmentUpdated = false;

  try {
    const sandbox = await ensureSandboxStarted(project.sandboxId);
    if (legacySecretsToReplace.length > 0) {
      await sandbox.updateSecrets(Object.fromEntries(
        project.sandboxSecrets
          .filter((secret) => !importedNames.has(secret.envName))
          .map((secret) => [secret.envName, secret.secretName]),
      ));
    }
    await sandbox.updateEnv(Object.fromEntries(
      entries.map((entry) => [entry.envName, entry.value]),
    ));
    environmentUpdated = true;

    await ctx.runMutation(internal.projects.upsertSandboxEnvironmentVariablesInternal, {
      authorId,
      projectId,
      variables: entries.map((entry) => ({
        envName: entry.envName,
        updatedAt: Date.now(),
      })),
    });

    const daytona = createDaytonaClient();
    for (const secret of legacySecretsToReplace) {
      await daytona.secret.delete(secret.secretId).catch((error: unknown) => {
        console.warn("Failed to delete a replaced Daytona secret", error);
      });
    }
    return { importedCount: entries.length, restarted: false };
  } catch (error) {
    if (!environmentUpdated && legacySecretsToReplace.length > 0) {
      try {
        const sandbox = await createDaytonaClient().get(project.sandboxId);
        await sandbox.updateSecrets(Object.fromEntries(
          project.sandboxSecrets.map((secret) => [secret.envName, secret.secretName]),
        ));
      } catch (rollbackError) {
        console.warn("Failed to restore Daytona secrets after a failed import", rollbackError);
      }
    }
    if (error instanceof ConvexError) throw error;
    throw new ConvexError({
      code: "SANDBOX_ENV_UPDATE_FAILED",
      message: errorMessage(error),
    });
  }
}

export const importSandboxEnvironmentVariables = action({
  args: {
    projectId: v.string(),
    entries: v.array(v.object({
      envName: v.string(),
      value: v.string(),
    })),
  },
  returns: v.object({
    importedCount: v.number(),
    restarted: v.boolean(),
  }),
  handler: async (ctx, args): Promise<{ importedCount: number; restarted: boolean }> => {
    const authorId = await requireUserId(ctx);
    if (args.entries.length === 0 || args.entries.length > MAX_BULK_ENV_COUNT) {
      throw new ConvexError({
        code: "INVALID_BULK_SECRET_COUNT",
        message: `Import between 1 and ${MAX_BULK_ENV_COUNT} variables at a time.`,
      });
    }
    if (args.entries.reduce((length, entry) => length + entry.value.length, 0) > MAX_BULK_ENV_VALUE_LENGTH) {
      throw new ConvexError({
        code: "BULK_SECRET_VALUES_TOO_LARGE",
        message: "The pasted environment file is too large to import at once.",
      });
    }

    const entries = args.entries.map((entry) => ({
      envName: validateSandboxEnvironmentInput(entry.envName, entry.value).envName,
      value: entry.value,
    }));
    if (new Set(entries.map((entry) => entry.envName)).size !== entries.length) {
      throw new ConvexError({ code: "DUPLICATE_ENV_NAMES", message: "Each imported variable name must be unique." });
    }

    const project = await ctx.runQuery(internal.projects.getSandboxEnvironmentInternal, {
      authorId,
      projectId: args.projectId,
    });
    requireNativeProvider(project.sandboxProvider, "project environment variables");
    return project.sandboxProvider === "e2b"
      ? await importE2BEnvironment(ctx, authorId, args.projectId, entries)
      : await importDaytonaEnvironment(ctx, authorId, args.projectId, project, entries);
  },
});

async function removeE2BEnvironmentVariable(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  envName: string,
) {
  return await withE2BEnvironmentLock(ctx, authorId, projectId, async (lock) => {
    const lockedSecret = lock.project.sandboxSecrets.find((secret) => secret.envName === envName);
    const lockedVariable = lock.project.sandboxEnvironmentVariables.find((variable) => variable.envName === envName);
    if (!lockedSecret && !lockedVariable) return null;
    let manifestUpdated = false;
    let committed = false;
    try {
      const remaining = lock.project.sandboxSecrets.filter((secret) => secret.envName !== envName);
      if (!await writeE2BManifest(lock, remaining)) {
        throw new ConvexError({ code: "SANDBOX_ENVIRONMENT_UPDATE_LOCK_LOST" });
      }
      manifestUpdated = true;
      await requireEnvironmentLock(lock);
      await ctx.runMutation(internal.projects.removeSandboxEnvironmentVariableInternal, {
        authorId,
        projectId,
        envName,
        operationId: lock.operationId,
      });
      committed = true;
      if (lockedSecret) await E2BSecret.destroy(lockedSecret.secretId);
      return null;
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      if (manifestUpdated) {
        try {
          await writeE2BManifest(lock, lock.project.sandboxSecrets, async () => {
            // Keep the secret reference so a failed provider deletion can be retried.
            if (committed && lockedSecret) {
              await ctx.runMutation(internal.projects.upsertSandboxSecretsInternal, {
                authorId,
                projectId,
                operationId: lock.operationId,
                secrets: [lockedSecret],
              });
            }
          });
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      const failure = rollbackErrors.length > 0
        ? new AggregateError([error, ...rollbackErrors], "E2B environment deletion and rollback failed.")
        : error;
      throw new ConvexError({
        code: "SANDBOX_ENV_DELETE_FAILED",
        message: errorMessage(failure),
      });
    }
  });
}

async function removeDaytonaEnvironmentVariable(
  ctx: ActionCtx,
  authorId: string,
  projectId: string,
  project: SandboxEnvironment,
  envName: string,
) {
  const existingSecret = project.sandboxSecrets.find((secret) => secret.envName === envName);
  const daytona = createDaytonaClient();
  const sandbox = await ensureSandboxStarted(project.sandboxId);
  const remaining = project.sandboxSecrets.filter((secret) => secret.envName !== envName);
  const remainingMap = Object.fromEntries(remaining.map((secret) => [secret.envName, secret.secretName]));

  try {
    await sandbox.updateEnv({}, { unset: [envName] });
    if (existingSecret) {
      await sandbox.updateSecrets(remainingMap);
      await daytona.secret.delete(existingSecret.secretId).catch((error: unknown) => {
        if (!isSandboxNotFoundError(error)) throw error;
      });
    }
    await ctx.runMutation(internal.projects.removeSandboxEnvironmentVariableInternal, {
      authorId,
      projectId,
      envName,
    });
    return null;
  } catch (error) {
    throw new ConvexError({
      code: "SANDBOX_ENV_DELETE_FAILED",
      message: errorMessage(error),
    });
  }
}

export const removeSandboxEnvironmentVariable = action({
  args: {
    projectId: v.string(),
    envName: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const authorId = await requireUserId(ctx);
    const project = await ctx.runQuery(internal.projects.getSandboxEnvironmentInternal, {
      authorId,
      projectId: args.projectId,
    });
    requireNativeProvider(project.sandboxProvider, "project environment variables");
    const exists = project.sandboxSecrets.some((secret) => secret.envName === args.envName)
      || project.sandboxEnvironmentVariables.some((variable) => variable.envName === args.envName);
    if (!exists) return null;

    return project.sandboxProvider === "e2b"
      ? await removeE2BEnvironmentVariable(ctx, authorId, args.projectId, args.envName)
      : await removeDaytonaEnvironmentVariable(ctx, authorId, args.projectId, project, args.envName);
  },
});

export const removeWithSandbox = action({
  args: {
    projectId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const project = await ctx.runQuery(internal.projects.getForRemovalInternal, {
      authorId,
      projectId: args.projectId,
    });

    if (project.sandboxId) {
      await ctx.runMutation(internal.sandboxCosts.markPendingFinalizationInternal, {
        authorId,
        projectId: project.projectId,
        sandboxId: project.sandboxId,
        sandboxName: project.sandboxName,
        repoFullName: project.repoFullName,
        sandboxProvider: project.sandboxProvider,
        sandboxCreatedAt: project.createdAt,
      });
      try {
        await deleteProviderSandbox(project.sandboxId, project.sandboxProvider);
      } catch (error) {
        if (!isSandboxNotFoundError(error)) {
          throw new ConvexError({
            code: "SANDBOX_DELETE_FAILED",
            message: errorMessage(error),
          });
        }
      }
      if (project.sandboxProvider === "e2b") {
        await ctx.scheduler.runAfter(0, internal.sandboxCostActions.syncOneSandboxCost, {
          sandboxId: project.sandboxId,
          finalize: true,
        });
      }
    }

    for (const secret of project.sandboxSecrets) {
      try {
        if (project.sandboxProvider === "e2b") {
          await E2BSecret.destroy(secret.secretId);
        } else {
          await createDaytonaClient().secret.delete(secret.secretId);
        }
      } catch (error) {
        if (!isSandboxNotFoundError(error)) {
          throw new ConvexError({
            code: "SANDBOX_SECRET_DELETE_FAILED",
            message: errorMessage(error),
          });
        }
      }
    }

    await ctx.runMutation(internal.projects.removeInternal, {
      authorId,
      projectId: args.projectId,
    });

    return null;
  },
});

export const bindProvisionedSandbox = action({
  args: {
    projectId: v.string(),
    sandboxId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);

    // Every failure before the binding mutation is a ConvexError, so a caller
    // can tell a rejected candidate (safe to delete) from a lost response.
    const { project, sandbox, e2bInfo, sandboxWorkDir } = await (async () => {
      const project = await ctx.runQuery(internal.projects.getSandboxBindingTargetInternal, {
        authorId,
        projectId: args.projectId,
      });
      const sandbox = await createProviderSandbox({
        provider: project.sandboxProvider,
        sandboxId: args.sandboxId,
        cacheKey: `bind:${project.projectId}`,
      });
      const e2bInfo = project.sandboxProvider === "e2b"
        ? await E2BSdkSandbox.getInfo(args.sandboxId, { requestTimeoutMs: 120_000 })
        : undefined;
      const identityMatches = project.sandboxProvider === "e2b"
        ? sandbox.runtime.name === autoprSandboxName(project.projectId)
          && e2bInfo?.metadata?.[AUTOPR_PROJECT_LABEL] === project.projectId
        : sandbox.runtime instanceof SdkSandboxRuntime
          // SDK sandboxes carry only the project label; see SdkSandboxRuntime.
          ? sandbox.runtime.labels[AUTOPR_PROJECT_LABEL] === project.projectId
          : isExpectedAutoprSandbox(sandbox.runtime, project.projectId);
      if (!identityMatches) {
        throw new ConvexError({
          code: "INVALID_SANDBOX_BINDING",
          message: "The provisioned sandbox belongs to a different project.",
        });
      }

      const sandboxWorkDir = defaultRepositoryPath(project);
      const status = await sandbox.git.status(sandboxWorkDir);
      if (!status.ok) throw new Error(status.output || "The sandbox repository is unavailable.");
      return { project, sandbox, e2bInfo, sandboxWorkDir };
    })().catch((error: unknown) => {
      if (error instanceof ConvexError) throw error;
      throw new ConvexError({ code: "SANDBOX_BIND_FAILED", message: errorMessage(error) });
    });

    // Readiness also starts cost tracking, which syncs E2B usage right away.
    await ctx.runMutation(internal.projects.markSandboxReadyInternal, {
      authorId,
      projectId: project.projectId,
      sandboxId: sandbox.id,
      sandboxProvider: project.sandboxProvider,
      sandboxName: sandbox.runtime.name,
      sandboxSnapshot: sandbox.runtime.snapshot,
      sandboxWorkDir,
      e2bCpuCount: e2bInfo?.cpuCount,
      e2bMemoryMB: e2bInfo?.memoryMB,
    });
    return null;
  },
});
