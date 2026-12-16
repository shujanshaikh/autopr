import { useCallback, useEffect, useRef, useState } from "react";

const MINUTE_MS = 60_000;
export const PRESENCE_CHECK_MS = MINUTE_MS;
export const PRESENCE_IDLE_MS = 10 * MINUTE_MS;
const PRESENCE_PROBE_MS = 8 * MINUTE_MS;
export const PRESENCE_OUTPUT_LIMIT_MS = 60 * MINUTE_MS;
const SANDBOX_SLEEP_MS = 2 * MINUTE_MS;

const INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

interface SandboxPresenceOptions {
  connected: boolean;
  visible: boolean;
  agentRunning: boolean;
  keepWhileHidden: boolean;
  ping: () => Promise<unknown>;
}

export function useSandboxPresence({ connected, visible, agentRunning, keepWhileHidden, ping }: SandboxPresenceOptions) {
  const [state, setState] = useState<"watching" | "probing" | "paused">("watching");
  const usedAt = useRef(0);
  const outputAt = useRef(0);
  const awakeAt = useRef(0);
  const paused = state === "paused";
  const probing = state === "probing";

  const wake = useCallback(() => {
    awakeAt.current = Date.now();
    void ping().catch(() => undefined);
  }, [ping]);

  useEffect(() => {
    if (!connected || paused || agentRunning) return;
    usedAt.current = Date.now();
    awakeAt.current = Date.now();
    setState("watching");

    const check = () => {
      const now = Date.now();
      const unusedFor = now - usedAt.current;
      const printing = now - outputAt.current < PRESENCE_IDLE_MS && unusedFor < PRESENCE_OUTPUT_LIMIT_MS;
      const slept = !keepWhileHidden && now - awakeAt.current >= SANDBOX_SLEEP_MS;
      if (slept || (unusedFor >= PRESENCE_IDLE_MS && !printing)) {
        setState("paused");
        return;
      }
      if (unusedFor >= PRESENCE_PROBE_MS) setState("probing");
      if (keepWhileHidden || document.visibilityState === "visible") wake();
    };

    const timer = setInterval(check, PRESENCE_CHECK_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [agentRunning, connected, keepWhileHidden, paused, wake]);

  useEffect(() => {
    if (!connected || !visible || paused) return;
    let point: { x: number; y: number } | undefined;
    const used = () => {
      usedAt.current = Date.now();
      setState("watching");
    };
    const moved = ({ clientX: x, clientY: y }: PointerEvent) => {
      if (point && (point.x !== x || point.y !== y)) used();
      point = { x, y };
    };
    const enteredFrame = () => {
      if (document.activeElement instanceof HTMLIFrameElement) used();
    };
    const options = { capture: true, passive: true };
    for (const name of INPUT_EVENTS) window.addEventListener(name, used, options);
    window.addEventListener("pointermove", moved, options);
    window.addEventListener("blur", enteredFrame);
    return () => {
      for (const name of INPUT_EVENTS) window.removeEventListener(name, used, options);
      window.removeEventListener("pointermove", moved, options);
      window.removeEventListener("blur", enteredFrame);
    };
  }, [connected, paused, probing, visible]);

  const noteOutput = useCallback(() => {
    outputAt.current = Date.now();
  }, []);

  const resume = useCallback(() => {
    const slept = Date.now() - awakeAt.current >= SANDBOX_SLEEP_MS;
    setState("watching");
    if (!slept) wake();
    return { slept };
  }, [wake]);

  return { paused, probing, noteOutput, resume };
}
