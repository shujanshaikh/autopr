import type { FitAddon } from "@xterm/addon-fit";
import type { ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api } from "@autopr/backend/convex/_generated/api";
import { useAction } from "convex/react";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useRef, useState } from "react";

import { useAppearance, useCodeText } from "#/lib/appearance";
import { usePalette } from "#/lib/palette";
import { reloadForStaleChunk } from "#/lib/stale-chunk-reload";
import { useLatestRef } from "#/lib/use-latest-ref";

import { SandboxPausedPrompt } from "./sandbox-paused-prompt";
import { useSandboxPresence } from "./use-sandbox-presence";

type SandboxTerminalViewProps = {
  projectId: string;
  threadId: string;
  active: boolean;
  agentRunning: boolean;
};

const TERMINAL_OPEN_TIMEOUT_MS = 30_000;

const LIGHT_ANSI = {
  black: "#24292f",
  red: "#cf222e",
  green: "#116329",
  yellow: "#4d2d00",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#1a7f37",
  brightYellow: "#633c01",
  brightBlue: "#218bff",
  brightMagenta: "#a475f9",
  brightCyan: "#3192aa",
  brightWhite: "#8c959f",
} satisfies ITheme;

function terminalTheme(element: HTMLElement): ITheme {
  const styles = getComputedStyle(element);
  const dark = element.closest(".dark") !== null;
  const ink = (alpha: number) => (dark ? `rgba(255, 255, 255, ${alpha})` : `rgba(0, 0, 0, ${alpha})`);
  return {
    ...(dark ? {} : LIGHT_ANSI),
    background: styles.backgroundColor,
    foreground: styles.color,
    cursor: styles.color,
    cursorAccent: styles.backgroundColor,
    selectionBackground: ink(0.16),
    scrollbarSliderBackground: ink(0.14),
    scrollbarSliderHoverBackground: ink(0.24),
    scrollbarSliderActiveBackground: ink(0.32),
  };
}

export function SandboxTerminalView({ projectId, threadId, active, agentRunning }: SandboxTerminalViewProps) {
  const getTerminalPreview = useAction(api.projectActions.getTerminalPreview);
  const refreshDesktopActivity = useAction(api.projectActions.refreshDesktopActivity);
  const { resolvedTheme } = useTheme();
  const palette = usePalette();
  const { colors } = useAppearance();
  const fontSize = useCodeText().fontSize + 1;
  const fontSizeRef = useLatestRef(fontSize);
  const [connection, setConnection] = useState<{ websocketUrl: string; attempt: number; xterm: typeof import("@xterm/xterm"); fit: typeof import("@xterm/addon-fit") }>();
  const [loading, setLoading] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string>();
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const loadedAttemptRef = useRef<number | undefined>(undefined);
  const ping = useCallback(() => refreshDesktopActivity({ projectId, threadId }), [projectId, refreshDesktopActivity, threadId]);
  const { paused, noteOutput, resume } = useSandboxPresence({ connected, visible: active, agentRunning, keepWhileHidden: true, ping });

  const resumeTerminal = () => {
    const { slept } = resume();
    if (connected && !slept) return;
    setConnection(undefined);
    setConnectionAttempt((attempt) => attempt + 1);
  };

  useEffect(() => {
    if (!active || loadedAttemptRef.current === connectionAttempt) return;
    let current = true;
    setLoading(true);
    setError(undefined);
    const requestTimer = setTimeout(() => {
      if (!current) return;
      current = false;
      setConnection(undefined);
      setLoading(false);
      setError("The terminal took too long to open. Reconnect to try again.");
    }, TERMINAL_OPEN_TIMEOUT_MS);

    void Promise.all([getTerminalPreview({ projectId, threadId }), import("@xterm/xterm"), import("@xterm/addon-fit")])
      .then(([preview, xterm, fit]) => {
        if (!current) return;
        clearTimeout(requestTimer);
        loadedAttemptRef.current = connectionAttempt;
        setConnection({ websocketUrl: preview.websocketUrl, attempt: connectionAttempt, xterm, fit });
      })
      .catch((cause) => {
        if (!current) return;
        reloadForStaleChunk(cause);
        clearTimeout(requestTimer);
        setConnection(undefined);
        setError(cause instanceof Error ? cause.message : "Could not open the terminal.");
        setLoading(false);
      });

    return () => {
      current = false;
      clearTimeout(requestTimer);
    };
  }, [active, connectionAttempt, getTerminalPreview, projectId, threadId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !connection) return;

    let disposed = false;
    const encoder = new TextEncoder();
    const terminal = new connection.xterm.Terminal({
      cursorBlink: true,
      fontFamily: getComputedStyle(container).getPropertyValue("--font-mono").trim() || "monospace",
      fontSize: fontSizeRef.current,
      scrollback: 5_000,
      theme: terminalTheme(container),
    });
    const fitAddon = new connection.fit.FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(container);
    fitAddon.fit();
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    const socket = new WebSocket(connection.websocketUrl, ["tty"]);
    socket.binaryType = "arraybuffer";
    const openTimer = setTimeout(() => {
      if (disposed) return;
      setConnection(undefined);
      setLoading(false);
      setError("The terminal took too long to open. Reconnect to try again.");
    }, TERMINAL_OPEN_TIMEOUT_MS);

    const sendCommand = (command: "0" | "1", payload: string) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(encoder.encode(command + payload));
      }
    };

    const handleOpen = () => {
      if (disposed) return;
      socket.send(encoder.encode(JSON.stringify({
        AuthToken: "",
        columns: terminal.cols,
        rows: terminal.rows,
      })));
      clearTimeout(openTimer);
      setError(undefined);
      setLoading(false);
      setConnected(true);
      if (container.getBoundingClientRect().width > 0) {
        fitAddon.fit();
        terminal.focus();
      }
    };
    const handleMessage = (event: MessageEvent) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const message = new Uint8Array(event.data);
      if (message[0] === "0".charCodeAt(0)) {
        terminal.write(message.subarray(1));
        noteOutput();
      }
    };
    const handleError = () => {
      if (disposed) return;
      clearTimeout(openTimer);
      setError("Terminal connection failed. Reconnect to try again.");
      setLoading(false);
      setConnected(false);
    };
    const handleClose = () => {
      if (disposed) return;
      clearTimeout(openTimer);
      setError("Terminal session ended. Reconnect to start a new session.");
      setLoading(false);
      setConnected(false);
    };

    socket.addEventListener("open", handleOpen);
    socket.addEventListener("message", handleMessage);
    socket.addEventListener("error", handleError);
    socket.addEventListener("close", handleClose);

    const inputSubscription = terminal.onData((data) => sendCommand("0", data));
    const resizeSubscription = terminal.onResize(({ cols, rows }) => {
      sendCommand("1", JSON.stringify({ columns: cols, rows }));
    });
    const resizeObserver = new ResizeObserver(() => {
      const { width, height } = container.getBoundingClientRect();
      if (width > 0 && height > 0) fitAddon.fit();
    });
    resizeObserver.observe(container);

    return () => {
      disposed = true;
      clearTimeout(openTimer);
      setConnected(false);
      socket.removeEventListener("open", handleOpen);
      socket.removeEventListener("message", handleMessage);
      socket.removeEventListener("error", handleError);
      socket.removeEventListener("close", handleClose);
      socket.close();
      inputSubscription.dispose();
      resizeSubscription.dispose();
      resizeObserver.disconnect();
      terminal.dispose();
      if (terminalRef.current === terminal) terminalRef.current = null;
      if (fitAddonRef.current === fitAddon) fitAddonRef.current = null;
      container.replaceChildren();
    };
  }, [connection, fontSizeRef, noteOutput]);

  useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.disableStdin = paused;
  }, [paused]);

  useEffect(() => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    if (terminal && container) terminal.options.theme = terminalTheme(container);
  }, [colors, palette, resolvedTheme]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal || terminal.options.fontSize === fontSize) return;
    terminal.options.fontSize = fontSize;
    if (containerRef.current?.offsetWidth) fitAddonRef.current?.fit();
  }, [fontSize]);

  useEffect(() => {
    if (!active) return;
    const frame = window.requestAnimationFrame(() => {
      fitAddonRef.current?.fit();
      terminalRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active]);

  return (
    <div className="autopr-terminal relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--autopr-terminal-bg)]">
      {error && !paused ? (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-destructive/25 bg-destructive/[0.055] px-3 py-1.5 font-mono text-[10px] text-destructive" role="alert">
          <span className="truncate">{error}</span>
          <button
            type="button"
            onClick={() => setConnectionAttempt((attempt) => attempt + 1)}
            className="shrink-0 text-foreground underline decoration-border underline-offset-2"
          >
            Reconnect
          </button>
        </div>
      ) : null}

      {paused ? <SandboxPausedPrompt className="absolute inset-0 z-10 bg-[var(--autopr-terminal-bg)]/90" onResume={resumeTerminal} /> : null}

      {loading ? (
        <div className="absolute inset-0 z-10 grid place-items-center bg-[var(--autopr-terminal-bg)] font-mono text-[11px] text-muted-foreground">
          Opening secure terminal…
        </div>
      ) : null}

      <div
        ref={containerRef}
        aria-label="Workspace terminal"
        className="min-h-0 flex-1 overflow-hidden bg-[var(--autopr-terminal-bg)] text-foreground"
        onMouseDown={() => terminalRef.current?.focus()}
        role="application"
      />
    </div>
  );
}
