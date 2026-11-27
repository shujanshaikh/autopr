import { Cache, Clock, Context, Duration, Effect, Exit, Layer, Option, Schedule, Schema } from "effect";

import { Keyed } from "../internal/keyed";
import { LenientOptional } from "../internal/schema";
import { compactDiagnostic, ComputerUseNotReadyError, errorMessage, SandboxTimeout, type SandboxError } from "./errors";
import type { ComputerUseApi, DesktopProcessStatus } from "./handle";

export const COMPUTER_USE_PROCESS_NAMES = ["xvfb", "xfce4", "x11vnc", "novnc"] as const;

export type ComputerUseProcessName = (typeof COMPUTER_USE_PROCESS_NAMES)[number];

/** The Promise-shaped process supervisor Daytona's SDK exposes. */
export type ComputerUseLifecycle = {
  start(): Promise<unknown>;
  getStatus(): Promise<unknown>;
  getProcessStatus?(processName: string): Promise<unknown>;
  restartProcess?(processName: string): Promise<unknown>;
  getProcessLogs?(processName: string): Promise<unknown>;
  getProcessErrors?(processName: string): Promise<unknown>;
};

export type EnsureComputerUseReadyOptions = {
  /** How long a ready desktop is trusted without inspecting it again. */
  cacheMs?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
};

export type RecoverComputerUseStreamOptions = Pick<EnsureComputerUseReadyOptions, "pollIntervalMs" | "timeoutMs"> & {
  /** Whether `port` inside the sandbox accepts connections. */
  probePort: (port: number) => Effect.Effect<boolean, unknown>;
};

type ProcessSnapshot = {
  processName: ComputerUseProcessName;
  running?: boolean;
  status?: string;
  error?: string;
};

type ComputerUseSnapshot = {
  status?: string;
  statusError?: string;
  processes: ProcessSnapshot[];
};

const DEFAULT_CACHE_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DIAGNOSTIC_TIMEOUT_MS = 1_000;
const VNC_SERVER_PORT = 5_901;
export const NOVNC_SERVER_PORT = 6_080;
const CACHE_CAPACITY = 1_024;

const StatusResponse = Schema.Union([Schema.String, Schema.Struct({ status: Schema.String })]);
/** Each field is read on its own: `"status": null` keeps `running`. */
const ProcessStatusResponse = Schema.Struct({
  running: LenientOptional(Schema.Boolean),
  status: LenientOptional(Schema.String),
});
const LogsResponse = Schema.Struct({ logs: Schema.optional(Schema.String) });
const ErrorsResponse = Schema.Struct({ errors: Schema.optional(Schema.String) });

const decodeStatus = (value: unknown) =>
  Option.match(Schema.decodeUnknownOption(StatusResponse)(value), {
    onNone: () => undefined,
    onSome: (response) => (typeof response === "string" ? response : response.status).trim().toLowerCase(),
  });
const decodeProcessStatus = (value: unknown): DesktopProcessStatus =>
  Option.getOrElse(Schema.decodeUnknownOption(ProcessStatusResponse)(value), () => ({}));

/**
 * Adapts a Promise-shaped supervisor such as Daytona's `sandbox.computerUse`,
 * decoding each response once. `call` wraps a provider call into its error.
 */
export function fromPromiseComputerUse(
  lifecycle: ComputerUseLifecycle,
  call: <A>(operation: () => PromiseLike<A>) => Effect.Effect<A, SandboxError>,
): ComputerUseApi {
  return {
    start: call(() => lifecycle.start()).pipe(Effect.asVoid),
    status: call(() => lifecycle.getStatus()).pipe(Effect.map(decodeStatus)),
    processStatus: lifecycle.getProcessStatus &&
      ((name) => call(() => lifecycle.getProcessStatus!(name)).pipe(Effect.map(decodeProcessStatus))),
    restartProcess: lifecycle.restartProcess &&
      ((name) => call(() => lifecycle.restartProcess!(name)).pipe(Effect.asVoid)),
    processLogs: lifecycle.getProcessLogs && ((name) =>
      call(() => lifecycle.getProcessLogs!(name)).pipe(
        Effect.map((response) => Option.getOrUndefined(Schema.decodeUnknownOption(LogsResponse)(response))?.logs),
      )),
    processErrors: lifecycle.getProcessErrors && ((name) =>
      call(() => lifecycle.getProcessErrors!(name)).pipe(
        Effect.map((response) => Option.getOrUndefined(Schema.decodeUnknownOption(ErrorsResponse)(response))?.errors),
      )),
  };
}

/** Fails with SandboxTimeout(`message`) when `self` has not settled by the epoch-millisecond `deadline`. */
const timeoutAt = (deadline: number, message: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.timeoutOrElse(self, {
        duration: Math.max(1, deadline - now),
        orElse: () => Effect.fail(new SandboxTimeout({ message })),
      }));

const pastDeadline = (deadline: number) => Effect.map(Clock.currentTimeMillis, (now) => now >= deadline);

/** Polls every `pollIntervalMs`, never sleeping past `deadline`. */
function pollUntil(deadline: number, pollIntervalMs: number) {
  return Schedule.spaced(pollIntervalMs).pipe(
    Schedule.modifyDelay(({ duration }) =>
      Effect.map(Clock.currentTimeMillis, (now) => Math.min(Duration.toMillis(duration), Math.max(0, deadline - now)))),
  );
}

function diagnosticBeforeTimeout<A>(
  operation: Effect.Effect<A, SandboxError> | undefined,
  message: string,
): Effect.Effect<A | undefined, SandboxError | SandboxTimeout> {
  if (!operation) return Effect.succeed(undefined);
  return Effect.timeoutOrElse(operation, {
    duration: DIAGNOSTIC_TIMEOUT_MS,
    orElse: () => Effect.fail(new SandboxTimeout({ message })),
  });
}

function inspectProcesses(api: ComputerUseApi, deadline: number): Effect.Effect<ProcessSnapshot[]> {
  const processStatus = api.processStatus;
  if (!processStatus) return Effect.succeed([]);

  return Effect.forEach(COMPUTER_USE_PROCESS_NAMES, (processName) =>
    processStatus(processName).pipe(
      timeoutAt(deadline, `Timed out reading ${processName} status.`),
      Effect.map((status): ProcessSnapshot => ({ processName, running: status.running, status: status.status })),
      Effect.catch((error) => Effect.succeed({ processName, error: errorMessage(error) })),
    ), { concurrency: "unbounded" });
}

function inspectComputerUse(api: ComputerUseApi, deadline: number): Effect.Effect<ComputerUseSnapshot> {
  const status = api.status.pipe(
    timeoutAt(deadline, "Timed out reading sandbox desktop status."),
    Effect.map((status) => ({ status, statusError: undefined })),
    Effect.catch((error) => Effect.succeed({ status: undefined, statusError: errorMessage(error) })),
  );
  return Effect.all([status, inspectProcesses(api, deadline)], { concurrency: "unbounded" }).pipe(
    Effect.map(([{ status, statusError }, processes]) => ({ status, statusError, processes })),
  );
}

function coreProcessesReady(snapshot: ComputerUseSnapshot): boolean {
  return snapshot.processes.length === COMPUTER_USE_PROCESS_NAMES.length
    && snapshot.processes.every((process) => process.running === true);
}

function desktopReady(snapshot: ComputerUseSnapshot): boolean {
  // A provider's aggregate state can briefly remain `active` after one of the
  // supervised processes exits. An explicit per-process failure must win over
  // that stale aggregate state so the failed service can be restarted.
  if (snapshot.processes.some((process) => process.running === false)) return false;
  return coreProcessesReady(snapshot) || snapshot.status === "active";
}

function transportProcessesReady(snapshot: ComputerUseSnapshot): boolean {
  return ["x11vnc", "novnc"].every((processName) => snapshot.processes.some(
    (process) => process.processName === processName && process.running === true,
  ));
}

function failedProcesses(snapshot: ComputerUseSnapshot): ComputerUseProcessName[] {
  return snapshot.processes.filter((process) => process.running === false).map((process) => process.processName);
}

/** Inspects until `ready` holds or `deadline` passes, and returns the last snapshot. */
function waitForReady(
  api: ComputerUseApi,
  deadline: number,
  pollIntervalMs: number,
  ready: (snapshot: ComputerUseSnapshot) => boolean = desktopReady,
): Effect.Effect<ComputerUseSnapshot> {
  return inspectComputerUse(api, deadline).pipe(Effect.repeat({
    until: (snapshot) => ready(snapshot) || pastDeadline(deadline),
    schedule: pollUntil(deadline, pollIntervalMs),
  }));
}

/** One bounded probe; a failed or timed-out probe reads as closed. */
function probePortOnce(
  probePort: RecoverComputerUseStreamOptions["probePort"],
  port: number,
  deadline: number,
): Effect.Effect<boolean> {
  return probePort(port).pipe(
    timeoutAt(deadline, `Timed out probing desktop port ${port}.`),
    Effect.orElseSucceed(() => false),
  );
}

/**
 * Probes until the port accepts connections or `deadline` passes. A failed
 * probe can succeed next time while the provider finishes binding the process.
 */
function waitForPort(
  probePort: RecoverComputerUseStreamOptions["probePort"],
  port: number,
  deadline: number,
  pollIntervalMs: number,
): Effect.Effect<boolean> {
  return probePortOnce(probePort, port, deadline).pipe(Effect.repeat({
    until: (open) => open || pastDeadline(deadline),
    schedule: pollUntil(deadline, pollIntervalMs),
  }));
}

const processDiagnostic = Effect.fnUntraced(function* (api: ComputerUseApi, process: ProcessSnapshot) {
  const parts = [
    process.processName,
    process.running === undefined ? undefined : `running=${process.running}`,
    process.status ? `status=${process.status}` : undefined,
    process.error ? `status_error=${compactDiagnostic(process.error)}` : undefined,
  ];

  const errors = yield* diagnosticBeforeTimeout(
    api.processErrors?.(process.processName),
    `Timed out reading ${process.processName} errors.`,
  ).pipe(
    Effect.map(compactDiagnostic),
    Effect.catch((error) => {
      parts.push(`errors_error=${compactDiagnostic(errorMessage(error))}`);
      return Effect.succeed(undefined);
    }),
  );
  if (errors) parts.push(`errors=${errors}`);

  if (!errors) {
    yield* diagnosticBeforeTimeout(
      api.processLogs?.(process.processName),
      `Timed out reading ${process.processName} logs.`,
    ).pipe(
      Effect.map((response) => {
        const logs = compactDiagnostic(response);
        if (logs) parts.push(`logs=${logs}`);
      }),
      Effect.catch((error) => Effect.sync(() => {
        parts.push(`logs_error=${compactDiagnostic(errorMessage(error))}`);
      })),
    );
  }

  return parts.filter(Boolean).join(" ");
});

const readinessError = Effect.fnUntraced(function* (
  api: ComputerUseApi,
  snapshot: ComputerUseSnapshot,
  errors: unknown[],
) {
  const attempts = Array.from(new Set(errors.map(errorMessage).filter(Boolean))).slice(0, 4);
  const processes = yield* Effect.forEach(
    snapshot.processes,
    (process) => processDiagnostic(api, process),
    { concurrency: "unbounded" },
  );
  return new ComputerUseNotReadyError({
    message: [
      "Sandbox desktop did not become ready without disrupting the active session.",
      snapshot.status ? `status=${snapshot.status}` : "status=unknown",
      snapshot.statusError ? `status_error=${compactDiagnostic(snapshot.statusError)}` : undefined,
      attempts.length > 0 ? `attempts: ${attempts.join(" | ")}` : undefined,
      processes.length > 0 ? `processes: ${processes.join("; ")}` : undefined,
    ].filter(Boolean).join(" "),
  });
});

/** Restarts each process in turn, recording failures in `errors` instead of stopping. */
function restartFailedProcesses(
  api: ComputerUseApi,
  processNames: ComputerUseProcessName[],
  errors: unknown[],
  deadline: number,
): Effect.Effect<void> {
  if (processNames.length === 0) return Effect.void;
  const restartProcess = api.restartProcess;
  if (!restartProcess) {
    return Effect.sync(() => {
      errors.push(new Error(`Cannot restart failed desktop processes: ${processNames.join(", ")}.`));
    });
  }

  return Effect.forEach(processNames, (processName) =>
    restartProcess(processName).pipe(
      timeoutAt(deadline, `Timed out restarting ${processName}.`),
      Effect.catch((error) => Effect.sync(() => {
        errors.push(new Error(`restart ${processName}: ${errorMessage(error)}`));
      })),
    ), { discard: true });
}

const deadlineAfter = (timeoutMs: number | undefined) =>
  Effect.map(Clock.currentTimeMillis, (now) => now + Math.max(0, timeoutMs ?? DEFAULT_TIMEOUT_MS));

/**
 * Ensures the sandbox's core desktop services are usable without stopping the
 * whole stack. Per-process health takes precedence over aggregate state,
 * and recovery is limited to services explicitly reported as down.
 */
const ensureReadyNow = Effect.fnUntraced(function* (
  api: ComputerUseApi,
  options: EnsureComputerUseReadyOptions,
): Effect.fn.Return<void, ComputerUseNotReadyError> {
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const deadline = yield* deadlineAfter(options.timeoutMs);
  const errors: unknown[] = [];
  let snapshot = yield* inspectComputerUse(api, deadline);

  if (!desktopReady(snapshot)) {
    const failed = failedProcesses(snapshot);
    if (failed.length > 0) {
      yield* restartFailedProcesses(api, failed, errors, deadline);
    } else {
      // Provider start is idempotent for services that are already running.
      // Unlike stop/start, it does not intentionally drop healthy VNC clients.
      yield* api.start.pipe(
        timeoutAt(deadline, "Timed out starting the sandbox desktop."),
        Effect.catch((error) => Effect.sync(() => {
          errors.push(error);
        })),
      );
    }

    snapshot = yield* waitForReady(api, deadline, pollIntervalMs);
  }

  if (!desktopReady(snapshot)) return yield* yield* readinessError(api, snapshot, errors);
});

/**
 * Reattaches the VNC transport after a client proves that a nominally running
 * stream cannot reach its downstream server. A healthy x11vnc stays attached
 * to the desktop while noVNC is replaced, preserving the active VNC session.
 */
const recoverStreamNow = Effect.fnUntraced(function* (
  api: ComputerUseApi,
  options: RecoverComputerUseStreamOptions,
): Effect.fn.Return<void, ComputerUseNotReadyError> {
  if (!api.restartProcess) {
    return yield* new ComputerUseNotReadyError({
      message: "The sandbox cannot restart the failed desktop stream processes.",
    });
  }

  const errors: unknown[] = [];
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const deadline = yield* deadlineAfter(options.timeoutMs);

  const x11vncWasReady = yield* probePortOnce(options.probePort, VNC_SERVER_PORT, deadline);
  if (!x11vncWasReady) {
    yield* restartFailedProcesses(api, ["x11vnc"], errors, deadline);
  }

  const x11vncReady = x11vncWasReady
    || (yield* waitForPort(options.probePort, VNC_SERVER_PORT, deadline, pollIntervalMs));
  if (!x11vncReady) {
    errors.push(new Error(`x11vnc did not accept connections on port ${VNC_SERVER_PORT}.`));
  } else {
    // noVNC must start after x11vnc is accepting downstream connections. A
    // running process flag alone can arrive before either socket is bound.
    yield* restartFailedProcesses(api, ["novnc"], errors, deadline);
    if (!(yield* waitForPort(options.probePort, NOVNC_SERVER_PORT, deadline, pollIntervalMs))) {
      errors.push(new Error(`noVNC did not accept connections on port ${NOVNC_SERVER_PORT}.`));
    }
  }

  const snapshot = yield* waitForReady(api, deadline, pollIntervalMs, transportProcessesReady);
  if (errors.length > 0 || !transportProcessesReady(snapshot)) {
    return yield* yield* readinessError(api, snapshot, errors);
  }
});

type ReadinessRequest = { api: ComputerUseApi; options: EnsureComputerUseReadyOptions };
type RecoveryRequest = { api: ComputerUseApi; options: RecoverComputerUseStreamOptions };

/**
 * Desktop readiness and VNC stream recovery. Callers that share a `key` share
 * one check in flight, and a ready desktop is trusted for `cacheMs`.
 */
export class ComputerUse extends Context.Service<ComputerUse, {
  ensureReady(
    key: string,
    api: ComputerUseApi,
    options?: EnsureComputerUseReadyOptions,
  ): Effect.Effect<void, ComputerUseNotReadyError>;
  recoverStream(
    key: string,
    api: ComputerUseApi,
    options: RecoverComputerUseStreamOptions,
  ): Effect.Effect<void, ComputerUseNotReadyError>;
  /** Forgets that `key`'s desktop was ready, so the next action inspects it. */
  invalidate(key: string): Effect.Effect<void>;
}>()("@autopr/agent/sandbox/ComputerUse") {
  static readonly layer = Layer.effect(ComputerUse, Effect.gen(function* () {
    const readiness = yield* Cache.makeWith(
      ({ payload }: Keyed<ReadinessRequest>) => ensureReadyNow(payload.api, payload.options),
      {
        capacity: CACHE_CAPACITY,
        timeToLive: (exit, { payload }) =>
          Exit.isSuccess(exit) ? Math.max(0, payload.options.cacheMs ?? DEFAULT_CACHE_MS) : Duration.zero,
      },
    );
    const invalidate = (key: string) => Cache.invalidate(readiness, Keyed.forKey<ReadinessRequest>(key));
    const recoveries = yield* Cache.makeWith(
      ({ key, payload }: Keyed<RecoveryRequest>) =>
        invalidate(key).pipe(Effect.andThen(recoverStreamNow(payload.api, payload.options))),
      { capacity: CACHE_CAPACITY, timeToLive: () => Duration.zero },
    );

    return ComputerUse.of({
      ensureReady: (key, api, options = {}) =>
        Cache.get(readiness, new Keyed(key, { api, options })).pipe(Effect.withSpan("ComputerUse.ensureReady")),
      recoverStream: (key, api, options) =>
        Cache.get(recoveries, new Keyed(key, { api, options })).pipe(Effect.withSpan("ComputerUse.recoverStream")),
      invalidate,
    });
  }));
}
