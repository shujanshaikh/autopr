"use node";

import { E2BSandboxes, type SandboxError } from "@autopr/agent/sandbox";
import { resolvedSandboxProvider } from "@autopr/config/sandbox-providers";
import { Clock, Config, Context, DateTime, Effect, Layer, Option, Predicate, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { type ActionContext, runMutation, runQuery } from "./action";
import type { ConvexFailure } from "./errors";
import { E2BLifecycleEvents, SandboxUsageError } from "./e2bUsage";

const AnalyticsPayload = Schema.Union([
  Schema.Array(Schema.Unknown),
  Schema.Record(Schema.String, Schema.Unknown),
]);
const decodeAnalyticsPayload = Schema.decodeUnknownOption(AnalyticsPayload);
const decodeRow = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const ROW_LIST_KEYS = ["sandboxes", "items", "data", "usage"];

/** The usage rows in an analytics response: the array itself, or the first known key holding one. */
function analyticsRows(payload: unknown): ReadonlyArray<unknown> {
  return Option.match(decodeAnalyticsPayload(payload), {
    onNone: () => [],
    onSome: (decoded) => {
      if (Array.isArray(decoded)) return decoded;
      const record = decoded as Record<string, unknown>;
      const rows = ROW_LIST_KEYS.map((key) => record[key]).find(Array.isArray);
      return rows ?? [];
    },
  });
}

/** Daytona's organization usage analytics, the authoritative price of a Daytona sandbox. */
export class DaytonaAnalytics extends Context.Service<DaytonaAnalytics, {
  /** What `sandboxId` cost between the two epoch-millisecond instants. */
  totalPrice(sandboxId: string, from: number, to: number): Effect.Effect<number, SandboxUsageError>;
}>()("@autopr/backend/DaytonaAnalytics") {
  static readonly layer = Layer.effect(DaytonaAnalytics, Effect.gen(function* () {
    // Optional here so actions that never sync Daytona costs need no analytics credentials.
    const apiUrl = yield* Config.option(Config.String("DAYTONA_ANALYTICS_API_URL"));
    const organizationId = yield* Config.option(Config.String("DAYTONA_ORGANIZATION_ID"));
    const apiKey = yield* Config.option(Config.Redacted("DAYTONA_API_KEY"));
    const client = yield* HttpClient.HttpClient;

    const totalPrice = Effect.fn("DaytonaAnalytics.totalPrice")(function* (sandboxId: string, from: number, to: number) {
      if (Option.isNone(apiUrl) || Option.isNone(organizationId) || Option.isNone(apiKey)) {
        return yield* new SandboxUsageError({
          message: "DAYTONA_ANALYTICS_API_URL, DAYTONA_ORGANIZATION_ID, and DAYTONA_API_KEY are required.",
        });
      }
      const base = apiUrl.value.endsWith("/") ? apiUrl.value : `${apiUrl.value}/`;
      const url = `${base}organization/${encodeURIComponent(organizationId.value)}/usage/sandbox`;
      const response = yield* HttpClientRequest.get(url).pipe(
        HttpClientRequest.setUrlParams({
          from: DateTime.formatIso(DateTime.makeUnsafe(from)),
          to: DateTime.formatIso(DateTime.makeUnsafe(to)),
        }),
        HttpClientRequest.bearerToken(Redacted.value(apiKey.value)),
        client.execute,
        Effect.mapError((cause) => new SandboxUsageError({ message: `Daytona analytics request failed: ${cause.message}`, cause })),
      );
      if (response.status < 200 || response.status >= 300) {
        return yield* new SandboxUsageError({ message: `Daytona analytics request failed (${response.status}).` });
      }
      const payload = yield* response.json.pipe(
        Effect.mapError((cause) => new SandboxUsageError({ message: `Daytona analytics returned invalid JSON: ${cause.message}`, cause })),
      );

      const match = analyticsRows(payload)
        .map((row) => Option.getOrUndefined(decodeRow(row)))
        .find((row) => row?.sandboxId === sandboxId || row?.sandbox_id === sandboxId);
      const price = match?.totalPrice ?? match?.total_price;
      if (!Predicate.isNumber(price)) {
        return yield* new SandboxUsageError({
          message: match ? "Daytona aggregate row has no totalPrice." : "Sandbox has not appeared in Daytona analytics yet.",
        });
      }
      return price;
    });

    return DaytonaAnalytics.of({ totalPrice });
  }));
}

/** Records what a sandbox has cost so far, from its provider's usage data. */
export class SandboxCostSync extends Context.Service<SandboxCostSync, {
  /**
   * Syncs one sandbox's cost. True when its row is current; a provider failure
   * is recorded on the row and returns false.
   */
  syncOne(sandboxId: string, finalize: boolean): Effect.Effect<boolean, ConvexFailure, ActionContext>;
}>()("@autopr/backend/SandboxCostSync") {
  static readonly layer: Layer.Layer<SandboxCostSync, never, E2BSandboxes | E2BLifecycleEvents | DaytonaAnalytics> =
    Layer.effect(SandboxCostSync, Effect.gen(function* () {
    const e2bSandboxes = yield* E2BSandboxes;
    const lifecycleEvents = yield* E2BLifecycleEvents;
    const analytics = yield* DaytonaAnalytics;

    const meteringSnapshot = (sandboxId: string) =>
      e2bSandboxes.info(sandboxId).pipe(Effect.map(Option.match({
        onNone: () => null,
        onSome: (info) => ({
          cpuCount: info.cpuCount,
          memoryMB: info.memoryMB,
          startedAt: info.startedAt.getTime(),
          running: info.state === "running",
          endAt: info.endAt.getTime(),
        }),
      })));

    const syncE2B = Effect.fnUntraced(function* (row: Doc<"sandboxCosts">) {
      // Read info after the event history so a recent pause/resume is reflected in the estimate.
      const events = yield* lifecycleEvents.list(row.sandboxId);
      const checkedAt = yield* Clock.currentTimeMillis;
      const snapshot = yield* meteringSnapshot(row.sandboxId);
      return yield* runMutation(internal.sandboxCosts.recordE2BUsageInternal, {
        sandboxId: row.sandboxId,
        events,
        snapshot,
        checkedAt,
      });
    });

    const syncDaytona = Effect.fnUntraced(function* (row: Doc<"sandboxCosts">, finalize: boolean) {
      const totalPrice = yield* analytics.totalPrice(row.sandboxId, row.sandboxCreatedAt, yield* Clock.currentTimeMillis);
      yield* runMutation(internal.sandboxCosts.recordSyncSuccessInternal, { sandboxId: row.sandboxId, totalPrice, finalize });
      return true;
    });

    const syncOne = Effect.fn("SandboxCostSync.syncOne")(function* (sandboxId: string, finalize: boolean) {
      const row: Doc<"sandboxCosts"> | null = yield* runQuery(internal.sandboxCosts.getBySandboxIdInternal, { sandboxId });
      if (!row) return false;
      const provider = resolvedSandboxProvider(row.sandboxProvider);
      if (row.status === "finalized" && (provider !== "e2b" ||
        (row.e2bUsageVersion === 1 && row.nextSyncAt === undefined))) return true;
      if (provider !== "e2b" && (finalize ? row.status !== "pending_finalization" : row.status !== "active")) return false;

      const sync: Effect.Effect<boolean, SandboxUsageError | SandboxError | ConvexFailure, ActionContext> =
        provider === "e2b" ? syncE2B(row) : syncDaytona(row, finalize);
      return yield* sync.pipe(Effect.catch((error) =>
        runMutation(internal.sandboxCosts.recordSyncFailureInternal, {
          sandboxId: row.sandboxId,
          error: error.message || "Sandbox cost sync failed.",
          finalize,
        }).pipe(Effect.as(false))));
    });

    return SandboxCostSync.of({ syncOne });
  }));
}
