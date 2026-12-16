import { useCallback, useEffect, useRef, useState } from "react";

const MINUTE_MS = 60_000;
const PRESENCE_IDLE_MS = 10 * MINUTE_MS;
const PRESENCE_PROBE_MS = 8 * MINUTE_MS;
const PRESENCE_OUTPUT_LIMIT_MS = 60 * MINUTE_MS;
const SANDBOX_SLEEP_MS = 2 * MINUTE_MS;

const INPUT_EVENTS = ["pointerdown", "keydown", "wheel"] as const;

const sandbox = { usedAt: 0, awakeAt: 0, wokeAt: 0 };

function noteAwake() {
  const now = Date.now();
  if (now - sandbox.awakeAt >= SANDBOX_SLEEP_MS) sandbox.wokeAt = now;
  sandbox.awakeAt = now;
}

interface SandboxPresenceOptions {
  connected: boolean;
  visible: boolean;
  agentRunning: boolean;
  keepWhileHidden: boolean;
  ping: () => Promise<unknown>;
}

export function useSandboxPresence({ connected, visible, agentRunning, keepWhileHidden, ping }: SandboxPresenceOptions) {
  const [state, setState] = useState<"watching" | "probing" | "paused">("watching");
  const outputAt = useRef(0);
  const pausedAt = useRef(0);
  const paused = state === "paused";
  const probing = state === "probing";

  const wake = useCallback(() => {
    noteAwake();
    void ping().catch(() => undefined);
  }, [ping]);

  useEffect(() => {
    if (!connected || !agentRunning) return;
    noteAwake();
    const timer = setInterval(noteAwake, MINUTE_MS);
    return () => clearInterval(timer);
  }, [agentRunning, connected]);

  useEffect(() => {
    if (!connected || paused || agentRunning) return;
    sandbox.usedAt = Date.now();
    noteAwake();

    const check = () => {
      const now = Date.now();
      const unusedFor = now - sandbox.usedAt;
      const printing = now - outputAt.current < PRESENCE_IDLE_MS && unusedFor < PRESENCE_OUTPUT_LIMIT_MS;
      const slept = !keepWhileHidden && now - sandbox.awakeAt >= SANDBOX_SLEEP_MS;
      if (slept || (unusedFor >= PRESENCE_IDLE_MS && !printing)) {
        pausedAt.current = now;
        setState("paused");
        return;
      }
      if (unusedFor >= PRESENCE_PROBE_MS) setState("probing");
      if (keepWhileHidden || document.visibilityState === "visible") wake();
    };

    const timer = setInterval(check, MINUTE_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [agentRunning, connected, keepWhileHidden, paused, wake]);

  useEffect(() => {
    if (!visible || paused) return;
    let point: { x: number; y: number } | undefined;
    const used = () => {
      sandbox.usedAt = Date.now();
      setState("watching");
    };
    const moved = ({ clientX: x, clientY: y }: PointerEvent) => {
      if (point && (point.x !== x || point.y !== y)) used();
      point = { x, y };
    };
    for (const name of INPUT_EVENTS) window.addEventListener(name, used, true);
    window.addEventListener("pointermove", moved, true);
    return () => {
      for (const name of INPUT_EVENTS) window.removeEventListener(name, used, true);
      window.removeEventListener("pointermove", moved, true);
    };
  }, [paused, probing, visible]);

  const noteOutput = useCallback(() => {
    outputAt.current = Date.now();
  }, []);

  const resume = useCallback(() => {
    const slept = Date.now() - sandbox.awakeAt >= SANDBOX_SLEEP_MS || sandbox.wokeAt >= pausedAt.current;
    setState("watching");
    if (!slept) wake();
    return { slept };
  }, [wake]);

  return { paused, probing, noteOutput, resume };
}
