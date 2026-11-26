const OPENING_TIMEOUT_MS = 15_000;
const CONFIRMATION_TIMEOUT_MS = 5_000;
const RETRY_DELAYS_MS = [500, 1_000, 2_000, 5_000, 10_000] as const;

export type DesktopRecoveryReason = "credentials" | "stream";
export type DesktopRecoveryResult = boolean | "current" | void;

export type DesktopConnectionState =
  | { state: "idle" }
  | { state: "connecting"; phase: "opening" | "reconnecting" }
  | { state: "connected" }
  | { state: "error"; error: string };

type DesktopRecoveryMachineOptions = {
  recover?: (
    reason: DesktopRecoveryReason,
  ) => DesktopRecoveryResult | Promise<DesktopRecoveryResult>;
  onStateChange: (state: DesktopConnectionState) => void;
  onOpeningTimeout?: () => void;
};

/** Owns desktop recovery timing so the RFB adapter only translates transport events. */
export function createDesktopRecoveryMachine({
  recover,
  onStateChange,
  onOpeningTimeout,
}: DesktopRecoveryMachineOptions) {
  let state: DesktopConnectionState = { state: "idle" };
  let disposed = false;
  let recoveryAttempt = 0;
  let recoveryPending = false;
  let operation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const transition = (next: DesktopConnectionState) => {
    if (disposed) return;
    state = next;
    onStateChange(next);
  };
  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const retryDelay = (attempt: number) => RETRY_DELAYS_MS[
    Math.min(attempt, RETRY_DELAYS_MS.length - 1)
  ] ?? 0;

  const requestRecovery = (reason: DesktopRecoveryReason) => {
    if (disposed || recoveryPending) return;
    clearTimer();

    if (!recover) {
      transition({
        state: "error",
        error: "The desktop stream ended and no recovery handler is available.",
      });
      return;
    }

    recoveryPending = true;
    const requestOperation = ++operation;
    transition({ state: "connecting", phase: "reconnecting" });

    void Promise.resolve()
      .then(() => recover(reason))
      .then((recovered) => {
        if (disposed || requestOperation !== operation) return;
        recoveryPending = false;

        if (recovered === false) {
          const delayMs = retryDelay(recoveryAttempt);
          recoveryAttempt += 1;
          timer = setTimeout(() => requestRecovery(reason), delayMs);
          return;
        }

        // Another viewer already published a newer route. Its store update
        // disposes this stale machine, so no confirmation retry is needed.
        if (recovered === "current") return;

        // The route owner disposes this machine when it publishes a new
        // revision. Ask again if that handoff never reaches the adapter.
        timer = setTimeout(() => requestRecovery(reason), CONFIRMATION_TIMEOUT_MS);
      })
      .catch(() => {
        if (disposed || requestOperation !== operation) return;
        recoveryPending = false;
        const delayMs = retryDelay(recoveryAttempt);
        recoveryAttempt += 1;
        timer = setTimeout(() => requestRecovery(reason), delayMs);
      });
  };

  return {
    getState: () => state,
    opening: (phase: "opening" | "reconnecting" = "opening") => {
      if (disposed) return;
      operation += 1;
      recoveryPending = false;
      recoveryAttempt = 0;
      clearTimer();
      transition({ state: "connecting", phase });
      timer = setTimeout(() => {
        onOpeningTimeout?.();
        requestRecovery("stream");
      }, OPENING_TIMEOUT_MS);
    },
    connected: () => {
      if (disposed) return;
      operation += 1;
      recoveryPending = false;
      recoveryAttempt = 0;
      clearTimer();
      transition({ state: "connected" });
    },
    recover: requestRecovery,
    fail: (error: string) => {
      if (disposed) return;
      operation += 1;
      recoveryPending = false;
      clearTimer();
      transition({ state: "error", error });
    },
    dispose: () => {
      disposed = true;
      operation += 1;
      recoveryPending = false;
      clearTimer();
    },
  };
}
