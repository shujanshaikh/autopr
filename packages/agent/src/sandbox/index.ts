import { Daytona, type Sandbox as NativeDaytonaSandbox } from "@daytona/sdk";
import { connectSandbox, type Sandbox } from "@opencoredev/sandbox-sdk";
import { daytona } from "@opencoredev/sandbox-sdk/daytona";
import { e2b } from "@opencoredev/sandbox-sdk/e2b";
import { sandboxDomainAllowList } from "@autopr/config/sandbox-network-policy";
import {
  isNativeSandboxProvider,
  sandboxProviderLabel,
} from "@autopr/config/sandbox-providers";

import { sleep } from "../async";
import {
  SANDBOX_IDLE_MINUTES,
  sandboxDefaultWorkDir,
  sandboxRepositoryDirectoryName,
  sandboxRepositoryPath,
  type SandboxProvider,
} from "./repo-path";
import { bashCommand } from "./shell";
import {
  createE2BSandbox,
  E2BSandboxRuntime,
  deleteE2BSandbox,
  getE2BSandboxWithoutStarting,
} from "./e2b";
import {
  createSdkSandboxRuntime,
  deleteSdkSandbox,
  getSdkSandboxWithoutStarting,
  SdkSandboxRuntime,
} from "./sdk-runtime";
export {
  getSdkSandboxStatus,
  SdkSandboxRuntime,
  stopSdkSandbox,
} from "./sdk-runtime";
export {
  E2B_ENV_MANIFEST,
  E2B_REQUEST_TIMEOUT_MS,
  E2B_TIMEOUT_MS,
  e2bRecordingFiles,
} from "./e2b";
export { SandboxRuntimeNotStartedError } from "./errors";
export {
  ensureComputerUseReady,
  recoverComputerUseStream,
} from "./computer-use-lifecycle";
export { shellQuote } from "./shell";
export {
  projectRepositoryPath,
  sandboxDefaultWorkDir,
  type SandboxProvider,
} from "./repo-path";

export interface SandboxContext {
  sandbox: SandboxAdapter;
  provider: SandboxProvider;
  workDir: string;
}

/** Provider-only lifecycle, desktop, and interactive session operations. */
export type SandboxRuntime = NativeDaytonaSandbox | E2BSandboxRuntime | SdkSandboxRuntime;
/** Runtimes with a desktop, previews, and recordings. */
export type NativeSandboxRuntime = NativeDaytonaSandbox | E2BSandboxRuntime;

/** Narrows to a runtime with a desktop and previews, for the computer tool and CUA client. */
export function requireNativeSandboxRuntime(runtime: SandboxRuntime): NativeSandboxRuntime {
  if (runtime instanceof SdkSandboxRuntime) {
    throw new Error(`${sandboxProviderLabel(runtime.provider)} sandboxes have no desktop.`);
  }
  return runtime;
}

/** The SDK owns commands, files and git; runtime holds Autopr's provider extensions. */
export type SandboxAdapter = Sandbox & { runtime: SandboxRuntime };

export interface SandboxSessionOptions {
  provider?: SandboxProvider;
  cacheKey?: string;
  sandboxId?: string;
  snapshot?: string;
  name?: string;
  labels?: Record<string, string>;
  repoUrl?: string;
  repoBranch?: string;
  repoName?: string;
  workDir?: string;
}

const DEFAULT_DAYTONA_SNAPSHOT = "autopr-cua";
const DEFAULT_E2B_TEMPLATE = "autopr";
const SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES = 2 * 60;
const SANDBOX_START_TIMEOUT_SECONDS = 120;
const SANDBOX_START_POLL_MS = 1_000;
const SANDBOX_DELETE_TIMEOUT_SECONDS = 120;
const SANDBOX_DELETE_POLL_MS = 2_000;
const DAYTONA_RATE_LIMIT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 10_000] as const;
const SANDBOX_LOOKUP_CACHE_MS = 5_000;
const sandboxContextPromises = new Map<string, {
  promise: Promise<SandboxContext>;
  expiresAt: number;
}>();
const sandboxLookupPromises = new Map<string, Promise<NativeDaytonaSandbox>>();
const recentSandboxes = new Map<string, { sandbox: NativeDaytonaSandbox; expiresAt: number }>();

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function isDaytonaRateLimitError(error: unknown) {
  if (error instanceof Error && error.name === "DaytonaRateLimitError") return true;
  const message = errorMessage(error).toLowerCase();
  if (message.includes("too many requests") || message.includes("throttlerexception")) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  return record.status === 429
    || record.status === "429"
    || record.statusCode === 429
    || record.statusCode === "429"
    || record.code === 429
    || record.code === "429";
}

export function isSandboxNotFoundError(error: unknown) {
  const message = errorMessage(error).toLowerCase();
  return message.includes("not found") || message.includes("404");
}

export function isSandboxStateChangeInProgressError(error: unknown) {
  return errorMessage(error).toLowerCase().includes("state change in progress");
}

/**
 * Retries Daytona rate-limit errors with backoff: five times, or with a
 * deadline, for as long as the next delay still ends before it.
 */
async function retryDaytonaRateLimit<T>(operation: () => Promise<T>, deadline?: number): Promise<T> {
  const delays = DAYTONA_RATE_LIMIT_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const delay = deadline === undefined ? delays[attempt] : delays[Math.min(attempt, delays.length - 1)];
      if (
        !isDaytonaRateLimitError(error)
        || delay === undefined
        || (deadline !== undefined && Date.now() + delay > deadline)
      ) throw error;
      await sleep(delay);
    }
  }
}

type ResolvedSandboxSessionOptions = SandboxSessionOptions & {
  provider: SandboxProvider;
  cacheKey: string;
  snapshot: string;
};

function resolveSessionOptions(options: SandboxSessionOptions = {}): ResolvedSandboxSessionOptions {
  const provider = options.provider ?? "daytona";
  const snapshot = options.snapshot
    ?? (provider === "e2b"
      ? process.env.E2B_TEMPLATE ?? DEFAULT_E2B_TEMPLATE
      : process.env.DAYTONA_SNAPSHOT ?? DEFAULT_DAYTONA_SNAPSHOT);
  const cacheKey = options.cacheKey
    ?? (options.sandboxId ? `${provider}:sandbox:${options.sandboxId}` : `${provider}:snapshot:${snapshot}`);

  return { ...options, provider, cacheKey, snapshot };
}

async function ensureSandboxStarted(sandbox: NativeDaytonaSandbox): Promise<NativeDaytonaSandbox> {
  if (sandbox.state && sandbox.state !== "started") {
    await sandbox.start(SANDBOX_START_TIMEOUT_SECONDS);
  }

  return sandbox;
}

async function ensureSandboxAutoArchiveInterval(sandbox: NativeDaytonaSandbox): Promise<NativeDaytonaSandbox> {
  if (sandbox.autoArchiveInterval !== SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES) {
    if (!sandbox.setAutoArchiveInterval) {
      throw new Error("This sandbox provider does not support automatic archiving.");
    }
    await sandbox.setAutoArchiveInterval(SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES);
  }

  return sandbox;
}

async function ensureRepoCloned(
  sandbox: SandboxAdapter,
  provider: SandboxProvider,
  repoUrl: string | undefined,
  repoBranch: string | undefined,
  repoName: string | undefined,
): Promise<string | undefined> {
  if (!repoUrl) {
    return undefined;
  }

  const repoPath = sandboxRepositoryPath(
    sandboxDefaultWorkDir(provider),
    sandboxRepositoryDirectoryName({ repoName, repoUrl }),
  );

  const status = await sandbox.git.status(repoPath);
  if (!status.ok) {
    const cloned = await sandbox.git.clone(repoUrl, { dir: repoPath, branch: repoBranch });
    if (!cloned.ok) throw new Error(cloned.output || "Could not clone the repository.");
  }
  return repoPath;
}

let daytonaClientCache: {
  apiKey?: string;
  apiUrl?: string;
  client: Daytona;
} | undefined;

/** The Daytona API client for the configured key and URL. */
export function daytonaClient() {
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

async function ensureSandboxNetworkPolicy(sandbox: NativeDaytonaSandbox) {
  const domainAllowList = sandboxDomainAllowList(process.env.DAYTONA_DOMAIN_ALLOW_LIST);
  if (sandboxDomainAllowList(sandbox.domainAllowList) === domainAllowList) return sandbox;
  if (sandbox.state && sandbox.state !== "started") {
    // A stopped sandbox can safely start with its existing, stricter policy so
    // the now-unrestricted default can be applied once Daytona accepts updates.
    if (!domainAllowList) return sandbox;
    throw new Error(
      "Refusing to start a sandbox whose network policy is missing or outdated. Recreate the sandbox to apply the configured domain allow-list before startup.",
    );
  }
  await sandbox.updateNetworkSettings({ domainAllowList });
  sandbox.domainAllowList = domainAllowList;
  return sandbox;
}

/**
 * Starts a Daytona sandbox under its network policy, or returns it when it is
 * already running. Concurrent calls share one start, and a started sandbox is
 * reused for a few seconds.
 */
export async function ensureDaytonaSandboxStarted(sandboxId: string): Promise<NativeDaytonaSandbox> {
  const cached = recentSandboxes.get(sandboxId);
  if (cached && cached.expiresAt > Date.now()) return cached.sandbox;
  if (cached) recentSandboxes.delete(sandboxId);

  const existing = sandboxLookupPromises.get(sandboxId);
  if (existing) return await existing;

  const pending = startDaytonaSandbox(sandboxId);
  sandboxLookupPromises.set(sandboxId, pending);
  try {
    const sandbox = await pending;
    recentSandboxes.set(sandboxId, {
      sandbox,
      expiresAt: Date.now() + SANDBOX_LOOKUP_CACHE_MS,
    });
    return sandbox;
  } finally {
    if (sandboxLookupPromises.get(sandboxId) === pending) {
      sandboxLookupPromises.delete(sandboxId);
    }
  }
}

/** Retries rate limits and in-progress state changes until the start deadline. */
async function startDaytonaSandbox(sandboxId: string): Promise<NativeDaytonaSandbox> {
  const daytona = daytonaClient();
  const deadline = Date.now() + SANDBOX_START_TIMEOUT_SECONDS * 1_000;
  for (;;) {
    try {
      return await retryDaytonaRateLimit(async () => {
        const sandbox = await ensureSandboxAutoArchiveInterval(await daytona.get(sandboxId));
        await ensureSandboxNetworkPolicy(sandbox);
        if (sandbox.state && sandbox.state !== "started") {
          await sandbox.start(Math.max(1, Math.ceil((deadline - Date.now()) / 1_000)));
        }
        return await ensureSandboxNetworkPolicy(sandbox);
      }, deadline);
    } catch (error) {
      if (!isSandboxStateChangeInProgressError(error) || Date.now() >= deadline) throw error;
      await sleep(SANDBOX_START_POLL_MS);
    }
  }
}

/** Stops a Daytona sandbox after any start in flight, and drops it from the started cache. */
export async function stopDaytonaSandbox(sandboxId: string): Promise<void> {
  await sandboxLookupPromises.get(sandboxId)?.catch(() => undefined);
  const sandbox = await daytonaClient().get(sandboxId);
  if (sandbox.state && sandbox.state !== "stopped" && sandbox.state !== "stopping") {
    await sandbox.stop();
  }
  recentSandboxes.delete(sandboxId);
}

async function createSandboxRuntime(options: SandboxSessionOptions = {}): Promise<SandboxRuntime> {
  const resolved = resolveSessionOptions(options);
  if (resolved.provider === "e2b") {
    return await createE2BSandbox(resolved);
  }
  if (!isNativeSandboxProvider(resolved.provider)) {
    return await createSdkSandboxRuntime(resolved.provider, resolved);
  }
  if (resolved.sandboxId) return await ensureDaytonaSandboxStarted(resolved.sandboxId);

  return ensureSandboxStarted(
    await daytonaClient().create({
      snapshot: resolved.snapshot,
      name: resolved.name,
      labels: resolved.labels,
      autoStopInterval: SANDBOX_IDLE_MINUTES,
      autoArchiveInterval: SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES,
      domainAllowList: sandboxDomainAllowList(process.env.DAYTONA_DOMAIN_ALLOW_LIST),
    }),
  );
}

const sdkHandles = new WeakMap<SandboxRuntime, Promise<SandboxAdapter>>();

export async function createSandbox(options: SandboxSessionOptions = {}): Promise<SandboxAdapter> {
  const runtime = await createSandboxRuntime(options);
  const existing = sdkHandles.get(runtime);
  if (existing) return existing;

  if (runtime instanceof SdkSandboxRuntime) {
    // The runtime's handle already runs commands in Bash.
    return Object.assign(runtime.box, { runtime });
  }

  const pending = (async () => {
    const base = runtime instanceof E2BSandboxRuntime ? e2b() : daytona();
    // Autopr owns the sandbox's lifecycle. The SDK's E2B transport destroys a
    // sandbox when it cannot kill a cancelled command; keep the project's disk.
    base.destroy = async () => {};
    const provider = { ...base, commandShell: "bash" as const };
    // Commands and background processes run the same way: in a login Bash, and
    // on E2B as the e2b user (the transport runs as root, but Autopr's
    // repositories and desktop belong to e2b) with the current secret manifest.
    const prepare = async <T extends { command: string; env: Record<string, string> }>(input: T): Promise<T> => ({
      ...input,
      command: bashCommand(input.command, runtime instanceof E2BSandboxRuntime ? "e2b" : undefined),
      env: runtime instanceof E2BSandboxRuntime
        ? { ...await runtime.commandEnvironment(), ...input.env }
        : input.env,
    });
    const exec = base.exec.bind(base);
    provider.exec = async (id, input) => exec(id, await prepare(input));
    const startProcess = base.startProcess?.bind(base);
    if (startProcess) provider.startProcess = async (id, input) => startProcess(id, await prepare(input));
    if (runtime instanceof E2BSandboxRuntime) {
      provider.files.write = async (_id, path, data) => {
        await runtime.fs.uploadFile(data, path);
      };
      provider.files.mkdir = async (_id, path) => {
        await runtime.makeDirectory(path);
      };
    }
    const sandbox = await connectSandbox(provider, runtime.id, { recoverSecrets: false });
    // E2B's SDK connection changes its timeout. Restore Autopr's idle window.
    if (runtime instanceof E2BSandboxRuntime) await runtime.refreshActivity();
    return Object.assign(sandbox, { runtime });
  })();
  sdkHandles.set(runtime, pending);
  try {
    return await pending;
  } catch (error) {
    sdkHandles.delete(runtime);
    if (!options.sandboxId) {
      try {
        await deleteSandbox(runtime.id, runtime instanceof E2BSandboxRuntime ? "e2b" : "daytona");
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Sandbox SDK connection failed and cleanup did not complete.");
      }
    }
    throw error;
  }
}

export async function getSandboxWithoutStarting(
  sandboxId: string,
  provider: SandboxProvider = "daytona",
): Promise<SandboxRuntime> {
  if (provider === "e2b") return await getE2BSandboxWithoutStarting(sandboxId);
  if (!isNativeSandboxProvider(provider)) return await getSdkSandboxWithoutStarting(provider, sandboxId);
  const daytona = daytonaClient();
  const sandbox = await daytona.get(sandboxId);
  return ensureSandboxNetworkPolicy(sandbox);
}

export async function deleteSandbox(
  sandboxId: string,
  provider: SandboxProvider = "daytona",
): Promise<void> {
  if (provider === "e2b") return await deleteE2BSandbox(sandboxId);
  if (!isNativeSandboxProvider(provider)) return await deleteSdkSandbox(provider, sandboxId);
  const daytona = daytonaClient();
  const pendingLookup = sandboxLookupPromises.get(sandboxId);
  if (pendingLookup) await pendingLookup.catch(() => undefined);
  sandboxLookupPromises.delete(sandboxId);
  recentSandboxes.delete(sandboxId);
  const deadline = Date.now() + SANDBOX_DELETE_TIMEOUT_SECONDS * 1_000;

  for (;;) {
    try {
      return await retryDaytonaRateLimit(async () => {
        const sandbox = await daytona.get(sandboxId);
        const timeoutSeconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1_000));
        await daytona.delete(sandbox, timeoutSeconds, true);
      }, deadline);
    } catch (error) {
      if (isSandboxNotFoundError(error)) return;
      if (!isSandboxStateChangeInProgressError(error) || Date.now() >= deadline) throw error;
      await sleep(SANDBOX_DELETE_POLL_MS);
    }
  }
}

export async function getSandboxContext(options: SandboxSessionOptions = {}): Promise<SandboxContext> {
  const resolved = resolveSessionOptions(options);
  const existingContext = sandboxContextPromises.get(resolved.cacheKey);

  if (existingContext && existingContext.expiresAt > Date.now()) {
    return await existingContext.promise;
  }
  if (existingContext) sandboxContextPromises.delete(resolved.cacheKey);

  const createdContext = createSandbox(resolved).then(async (sandbox) => {
    if (resolved.workDir) {
      return {
        sandbox,
        provider: resolved.provider,
        workDir: resolved.workDir,
      };
    }

    const clonedRepoPath = await ensureRepoCloned(
      sandbox,
      resolved.provider,
      resolved.repoUrl,
      resolved.repoBranch,
      resolved.repoName,
    );

    return {
      sandbox,
      provider: resolved.provider,
      workDir: clonedRepoPath ?? sandboxDefaultWorkDir(resolved.provider),
    };
  });

  const entry = {
    promise: createdContext,
    expiresAt: Number.POSITIVE_INFINITY,
  };
  const recoverableContext = createdContext.then((context) => {
    if (sandboxContextPromises.get(resolved.cacheKey) === entry) {
      entry.expiresAt = Date.now() + SANDBOX_LOOKUP_CACHE_MS;
      const evictionTimer = setTimeout(() => {
        if (
          sandboxContextPromises.get(resolved.cacheKey) === entry
          && entry.expiresAt <= Date.now()
        ) {
          sandboxContextPromises.delete(resolved.cacheKey);
        }
      }, SANDBOX_LOOKUP_CACHE_MS);
      (evictionTimer as { unref?: () => void }).unref?.();
    }
    return context;
  }).catch((error) => {
    if (sandboxContextPromises.get(resolved.cacheKey) === entry) {
      sandboxContextPromises.delete(resolved.cacheKey);
    }
    throw error;
  });
  entry.promise = recoverableContext;
  sandboxContextPromises.set(resolved.cacheKey, entry);
  return await recoverableContext;
}
