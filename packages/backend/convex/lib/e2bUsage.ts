import { Config, Context, DateTime, Duration, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const PAGE_SIZE = 100;
const REQUEST_TIMEOUT = Duration.seconds(30);
const LIFECYCLE_TYPES = ["created", "resumed", "paused", "killed"].map((type) => `sandbox.lifecycle.${type}`);

const Execution = Schema.Struct({
  started_at: Schema.DateTimeUtcFromString,
  vcpu_count: Schema.Number.check(Schema.isGreaterThan(0)),
  memory_mb: Schema.Number.check(Schema.isGreaterThan(0)),
  execution_time: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
});
const EventData = Schema.NullishOr(Schema.Struct({ execution: Schema.optional(Execution) }));

/** One lifecycle event as E2B's events API returns it, in either payload version. */
const LifecycleEvent = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  timestamp: Schema.DateTimeUtcFromString,
  sandbox_id: Schema.optional(Schema.String),
  sandboxId: Schema.optional(Schema.String),
  sandbox_execution_id: Schema.optional(Schema.String),
  sandboxExecutionId: Schema.optional(Schema.String),
  event_data: Schema.optional(EventData),
  eventData: Schema.optional(EventData),
});
const LifecyclePage = Schema.Array(LifecycleEvent);

export type E2BUsageEvent = {
  id: string;
  type: string;
  timestamp: number;
  sandboxId: string;
  executionId: string;
  execution?: { started_at: number; vcpu_count: number; memory_mb: number; execution_time: number };
};
export type E2BExecutionUsage = {
  executionId: string;
  startedAt: number;
  stoppedAt?: number;
  runningMs?: number;
  cpuCount?: number;
  memoryMB?: number;
  providerMeasured?: boolean;
};

/** Reading a sandbox's usage from its provider failed. The message is stored as the sync error. */
export class SandboxUsageError extends Schema.TaggedError<SandboxUsageError>()("SandboxUsageError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** One event in the shape cost tracking stores, or none when it names another sandbox or no execution. */
function normalizeEvent(sandboxId: string, event: typeof LifecycleEvent.Type): Option.Option<E2BUsageEvent> {
  const eventSandboxId = event.sandbox_id ?? event.sandboxId;
  const executionId = event.sandbox_execution_id ?? event.sandboxExecutionId;
  if (eventSandboxId !== sandboxId || !executionId) return Option.none();
  const execution = (event.event_data ?? event.eventData)?.execution;
  return Option.some({
    id: event.id,
    type: event.type,
    timestamp: DateTime.toEpochMillis(event.timestamp),
    sandboxId: eventSandboxId,
    executionId,
    ...(execution
      ? { execution: { ...execution, started_at: DateTime.toEpochMillis(execution.started_at) } }
      : {}),
  });
}

/**
 * E2B's sandbox lifecycle events API, which is separate from the sandbox SDK's
 * OpenAPI specification: https://docs.e2b.dev/sandbox/lifecycle-events-api
 */
export class E2BLifecycleEvents extends Context.Service<E2BLifecycleEvents, {
  /** Every lifecycle event of `sandboxId`, oldest first. */
  list(sandboxId: string): Effect.Effect<E2BUsageEvent[], SandboxUsageError>;
}>()("@autopr/backend/E2BLifecycleEvents") {
  static readonly layer = Layer.effect(E2BLifecycleEvents, Effect.gen(function* () {
    // Optional here so actions that never track usage need no E2B credentials.
    const apiKey = yield* Config.option(Config.Redacted("E2B_API_KEY"));
    const domain = yield* Config.String("E2B_DOMAIN").pipe(Config.withDefault("e2b.app"));
    const baseUrl = yield* Config.String("E2B_API_URL").pipe(Config.withDefault(`https://api.${domain}`));
    const client = yield* HttpClient.HttpClient;

    const page = (sandboxId: string, key: Redacted.Redacted, offset: number) =>
      HttpClientRequest.get(`${baseUrl.replace(/\/$/, "")}/events/sandboxes/${encodeURIComponent(sandboxId)}`).pipe(
        HttpClientRequest.setHeader("X-API-Key", Redacted.value(key)),
        HttpClientRequest.setUrlParams({ limit: String(PAGE_SIZE), offset: String(offset), orderAsc: "true" }),
        HttpClientRequest.appendUrlParams(LIFECYCLE_TYPES.map((type) => ["types", type] as const)),
        client.execute,
        Effect.flatMap((response) => response.status >= 200 && response.status < 300
          ? HttpClientResponse.schemaBodyJson(LifecyclePage)(response).pipe(Effect.mapError((cause) =>
              new SandboxUsageError({ message: `E2B returned an invalid lifecycle page: ${cause.message}`, cause })))
          : Effect.fail(new SandboxUsageError({ message: `E2B lifecycle request failed (${response.status}).` }))),
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () => Effect.fail(new SandboxUsageError({ message: "E2B lifecycle request timed out." })),
        }),
        Effect.catchTag("HttpClientError", (cause) =>
          Effect.fail(new SandboxUsageError({ message: `E2B lifecycle request failed: ${cause.message}`, cause }))),
      );

    const list = Effect.fn("E2BLifecycleEvents.list")(function* (sandboxId: string) {
      if (Option.isNone(apiKey)) {
        return yield* new SandboxUsageError({ message: "E2B_API_KEY is required for sandbox usage tracking." });
      }
      const key = apiKey.value;
      const events = yield* Stream.paginate(0, (offset: number) =>
        page(sandboxId, key, offset).pipe(Effect.map((events) =>
          [events, events.length < PAGE_SIZE ? Option.none() : Option.some(offset + PAGE_SIZE)] as const)),
      ).pipe(Stream.runCollect);
      const normalized = events.map((event) => normalizeEvent(sandboxId, event));
      if (normalized.some(Option.isNone)) {
        return yield* new SandboxUsageError({
          message: "E2B returned an event with an unexpected sandbox or missing execution ID.",
        });
      }
      return normalized.flatMap((event) => Option.toArray(event));
    });

    return E2BLifecycleEvents.of({ list });
  }));
}

/** Merge executions by provider ID, so retries and pause-then-kill never add runtime twice. */
export function mergeE2BExecutions(
  existing: E2BExecutionUsage[],
  events: E2BUsageEvent[],
) {
  const executions = new Map<string, E2BExecutionUsage>(existing.map((execution) => [execution.executionId, {
    executionId: execution.executionId,
    startedAt: execution.startedAt,
    stoppedAt: execution.stoppedAt,
    runningMs: execution.runningMs,
    cpuCount: execution.cpuCount,
    memoryMB: execution.memoryMB,
    providerMeasured: execution.providerMeasured,
  }]));
  for (const event of [...events].sort((a, b) => a.timestamp - b.timestamp)) {
    const previous = executions.get(event.executionId);
    if (event.type === "sandbox.lifecycle.created" || event.type === "sandbox.lifecycle.resumed") {
      if (!previous) executions.set(event.executionId, {
        executionId: event.executionId,
        startedAt: event.timestamp,
      });
      continue;
    }
    if (event.type !== "sandbox.lifecycle.paused" && event.type !== "sandbox.lifecycle.killed") continue;
    // v2 terminal events include actual runtime in milliseconds and allocated resources.
    // v1 events require a matching start event to estimate the execution duration.
    if (event.execution && (!previous?.providerMeasured || event.timestamp < (previous.stoppedAt ?? Infinity))) {
      executions.set(event.executionId, {
        executionId: event.executionId,
        startedAt: event.execution.started_at,
        stoppedAt: event.timestamp,
        runningMs: event.execution.execution_time,
        cpuCount: event.execution.vcpu_count,
        memoryMB: event.execution.memory_mb,
        providerMeasured: true,
      });
    } else if (previous && !previous.providerMeasured && event.timestamp < (previous.stoppedAt ?? Infinity)) {
      executions.set(event.executionId, {
        ...previous,
        stoppedAt: event.timestamp,
        runningMs: Math.max(0, event.timestamp - previous.startedAt),
      });
    }
  }
  return [...executions.values()];
}
