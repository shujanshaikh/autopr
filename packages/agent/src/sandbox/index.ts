import { Daytona, type Sandbox as NativeDaytonaSandbox } from "@daytona/sdk";
import { connectSandbox, type Sandbox } from "@opencoredev/sandbox-sdk";
import { daytona } from "@opencoredev/sandbox-sdk/daytona";
import { e2b } from "@opencoredev/sandbox-sdk/e2b";
import {
  isNativeSandboxProvider,
  sandboxProviderLabel,
} from "@autopr/config/sandbox-providers";

import { sleep } from "../async";
import { errorMessage } from "./errors";
import { SANDBOX_IDLE_MINUTES, type SandboxProvider } from "./repo-path";
import { bashCommand } from "./shell";
import {
  connectE2BSandbox,
  createE2BSandbox,
  E2BSandboxRuntime,
  deleteE2BSandbox,
  getE2BSandboxStatus,
  getE2BSandboxWithoutStarting,
  pauseE2BSandbox,
} from "./e2b";
import {
  createSdkSandboxRuntime,
  deleteSdkSandbox,
  getSdkSandboxStatus,
  getSdkSandboxWithoutStarting,
  SdkSandboxRuntime,
  stopSdkSandbox,
} from "./sdk-runtime";
export { SdkSandboxRuntime } from "./sdk-runtime";
export {
  connectE2BSandbox,
  E2B_ENV_MANIFEST,
  getE2BSandboxInfo,
} from "./e2b";
export { SandboxRuntimeNotStartedError } from "./errors";
export {
  ensureComputerUseReady,
  NOVNC_SERVER_PORT,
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

/** createSandbox starts `sandboxId`, or creates a sandbox with this name and labels. */
export interface CreateSandboxOptions {
  provider: SandboxProvider;
  sandboxId?: string;
  name?: string;
  labels?: Record<string, string>;
}

/** A sandbox and the directory a run works in. Sessions with one `cacheKey` share a connection. */
export interface SandboxSessionOptions {
  provider: SandboxProvider;
  cacheKey?: string;
  sandboxId?: string;
  workDir: string;
}

export type SandboxRuntimeStatus = "started" | "stopped" | "archived" | "unknown";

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

function sandboxSnapshot(provider: SandboxProvider) {
  return provider === "e2b"
    ? process.env.E2B_TEMPLATE ?? DEFAULT_E2B_TEMPLATE
    : process.env.DAYTONA_SNAPSHOT ?? DEFAULT_DAYTONA_SNAPSHOT;
}

function sessionCacheKey({ provider, cacheKey, sandboxId }: SandboxSessionOptions) {
  return cacheKey
    ?? (sandboxId ? `${provider}:sandbox:${sandboxId}` : `${provider}:snapshot:${sandboxSnapshot(provider)}`);
}

/** Daytona treats an empty allow-list as unset, which leaves outbound internet open. */
function daytonaDomainAllowList(configuredValue?: string) {
  return configuredValue?.trim() ?? "";
}

function normalizeSandboxRuntimeStatus(state: unknown): SandboxRuntimeStatus {
  if (typeof state !== "string") return "unknown";
  const normalized = state.toLowerCase();
  if (normalized === "started" || normalized === "running") return "started";
  if (normalized === "archived") return "archived";
  if (normalized === "stopped" || normalized === "stopping") return "stopped";
  return "unknown";
}

async function ensureSandboxStarted(sandbox: NativeDaytonaSandbox): Promise<NativeDaytonaSandbox> {
  if (sandbox.state && sandbox.state !== "started") {
    await sandbox.start(SANDBOX_START_TIMEOUT_SECONDS);
  }

  return sandbox;
}

async function ensureSandboxAutoArchiveInterval(sandbox: NativeDaytonaSandbox): Promise<NativeDaytonaSandbox> {
  if (sandbox.autoArchiveInterval !== SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES) {
    await sandbox.setAutoArchiveInterval(SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES);
  }

  return sandbox;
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
  const domainAllowList = daytonaDomainAllowList(process.env.DAYTONA_DOMAIN_ALLOW_LIST);
  if (daytonaDomainAllowList(sandbox.domainAllowList) === domainAllowList) return sandbox;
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
async function stopDaytonaSandbox(sandboxId: string): Promise<void> {
  await sandboxLookupPromises.get(sandboxId)?.catch(() => undefined);
  const sandbox = await daytonaClient().get(sandboxId);
  if (sandbox.state && sandbox.state !== "stopped" && sandbox.state !== "stopping") {
    await sandbox.stop();
  }
  recentSandboxes.delete(sandboxId);
}

/** Starts or resumes a sandbox, and returns its provider runtime. */
export async function startSandbox(sandboxId: string, provider: SandboxProvider): Promise<SandboxRuntime> {
  if (provider === "e2b") return await connectE2BSandbox(sandboxId);
  if (!isNativeSandboxProvider(provider)) return await createSdkSandboxRuntime(provider, { sandboxId });
  return await ensureDaytonaSandboxStarted(sandboxId);
}

/** Stops or pauses a sandbox. Every provider keeps its disk, and startSandbox resumes it. */
export async function stopSandbox(sandboxId: string, provider: SandboxProvider): Promise<void> {
  if (provider === "e2b") return await pauseE2BSandbox(sandboxId);
  if (!isNativeSandboxProvider(provider)) return await stopSdkSandbox(provider, sandboxId);
  await stopDaytonaSandbox(sandboxId);
}

/** Reads a sandbox's state without starting it. */
export async function getSandboxStatus(
  sandboxId: string,
  provider: SandboxProvider,
): Promise<{ status: SandboxRuntimeStatus; rawState?: string }> {
  if (provider === "e2b") return await getE2BSandboxStatus(sandboxId);
  if (!isNativeSandboxProvider(provider)) {
    const state = await getSdkSandboxStatus(provider, sandboxId);
    return { status: state === "running" ? "started" : state === "deleted" ? "unknown" : "stopped", rawState: state };
  }
  const { state } = await daytonaClient().get(sandboxId);
  const rawState = typeof state === "string" ? state : undefined;
  return { status: normalizeSandboxRuntimeStatus(rawState), rawState };
}

async function createSandboxRuntime(options: CreateSandboxOptions): Promise<SandboxRuntime> {
  if (options.sandboxId) return await startSandbox(options.sandboxId, options.provider);
  if (options.provider === "e2b") {
    return await createE2BSandbox({ ...options, template: sandboxSnapshot(options.provider) });
  }
  if (!isNativeSandboxProvider(options.provider)) {
    return await createSdkSandboxRuntime(options.provider, options);
  }

  return ensureSandboxStarted(
    await daytonaClient().create({
      snapshot: sandboxSnapshot(options.provider),
      name: options.name,
      labels: options.labels,
      autoStopInterval: SANDBOX_IDLE_MINUTES,
      autoArchiveInterval: SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES,
      domainAllowList: daytonaDomainAllowList(process.env.DAYTONA_DOMAIN_ALLOW_LIST),
    }),
  );
}

const sdkHandles = new WeakMap<SandboxRuntime, Promise<SandboxAdapter>>();

export async function createSandbox(options: CreateSandboxOptions): Promise<SandboxAdapter> {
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
        await deleteSandbox(runtime.id, options.provider);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Sandbox SDK connection failed and cleanup did not complete.");
      }
    }
    throw error;
  }
}

export async function getSandboxWithoutStarting(
  sandboxId: string,
  provider: SandboxProvider,
): Promise<SandboxRuntime> {
  if (provider === "e2b") return await getE2BSandboxWithoutStarting(sandboxId);
  if (!isNativeSandboxProvider(provider)) return await getSdkSandboxWithoutStarting(provider, sandboxId);
  const daytona = daytonaClient();
  const sandbox = await daytona.get(sandboxId);
  return ensureSandboxNetworkPolicy(sandbox);
}

export async function deleteSandbox(
  sandboxId: string,
  provider: SandboxProvider,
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

export async function getSandboxContext(options: SandboxSessionOptions): Promise<SandboxContext> {
  const cacheKey = sessionCacheKey(options);
  const existingContext = sandboxContextPromises.get(cacheKey);

  if (existingContext && existingContext.expiresAt > Date.now()) {
    return await existingContext.promise;
  }
  if (existingContext) sandboxContextPromises.delete(cacheKey);

  const createdContext = createSandbox(options).then((sandbox) => ({
    sandbox,
    provider: options.provider,
    workDir: options.workDir,
  }));

  const entry = {
    promise: createdContext,
    expiresAt: Number.POSITIVE_INFINITY,
  };
  const recoverableContext = createdContext.then((context) => {
    if (sandboxContextPromises.get(cacheKey) === entry) {
      entry.expiresAt = Date.now() + SANDBOX_LOOKUP_CACHE_MS;
      const evictionTimer = setTimeout(() => {
        if (
          sandboxContextPromises.get(cacheKey) === entry
          && entry.expiresAt <= Date.now()
        ) {
          sandboxContextPromises.delete(cacheKey);
        }
      }, SANDBOX_LOOKUP_CACHE_MS);
      (evictionTimer as { unref?: () => void }).unref?.();
    }
    return context;
  }).catch((error) => {
    if (sandboxContextPromises.get(cacheKey) === entry) {
      sandboxContextPromises.delete(cacheKey);
    }
    throw error;
  });
  entry.promise = recoverableContext;
  sandboxContextPromises.set(cacheKey, entry);
  return await recoverableContext;
}
