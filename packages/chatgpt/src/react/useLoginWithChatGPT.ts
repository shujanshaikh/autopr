"use client";

import type { ChatGPTUser, LoginStatus } from "../core/types.ts";
import { useCallback, useEffect, useRef, useState } from "react";

const BASE_PATH = "/api/chatgpt";
const POLL_INTERVAL_MS = 2500;

/** Server statuses plus the transient hydration/connecting phases. */
export type ClientLoginStatus = LoginStatus | "loading" | "connecting";

export interface UseLoginWithChatGPTOptions {
  onAuthenticated?: (user: ChatGPTUser | undefined) => void;
  onError?: (error: Error) => void;
}

export interface LoginWithChatGPTState {
  status: ClientLoginStatus;
  user?: ChatGPTUser;
  userCode?: string;
  verificationUrl?: string;
  /** `true` briefly after the code is copied to the clipboard. */
  copied: boolean;
  error?: string;
}

export interface UseLoginWithChatGPTResult extends LoginWithChatGPTState {
  /** Starts the device-code login and begins polling `/status`. */
  login: () => Promise<void>;
  logout: () => Promise<void>;
  copyCode: () => Promise<void>;
  isAuthenticated: boolean;
  isPending: boolean;
}

interface StatusResponse {
  status: LoginStatus;
  user?: ChatGPTUser;
}

interface LoginResponse {
  status: LoginStatus;
  userCode: string;
  verificationUrl: string;
  interval: number;
  expiresAt: number;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE_PATH}${path}`, {
    credentials: "same-origin",
    ...init,
  });
  if (!response.ok) throw new Error(`Request to ${path} failed (${response.status}).`);
  return (await response.json()) as T;
}

/** Drives the Login with ChatGPT device-code flow against the `/api/chatgpt` handler. */
export function useLoginWithChatGPT(
  options: UseLoginWithChatGPTOptions = {},
): UseLoginWithChatGPTResult {
  const [state, setState] = useState<LoginWithChatGPTState>({ status: "loading", copied: false });

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onAuthenticatedRef = useRef(options.onAuthenticated);
  const onErrorRef = useRef(options.onError);

  useEffect(() => {
    onAuthenticatedRef.current = options.onAuthenticated;
    onErrorRef.current = options.onError;
  }, [options.onAuthenticated, options.onError]);

  const resetCopiedSoon = useCallback(() => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      setState((prev) => ({ ...prev, copied: false }));
      copiedTimerRef.current = undefined;
    }, 2000);
  }, []);

  const copyCode = useCallback(async () => {
    const code = state.userCode;
    if (!code || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(code);
      setState((prev) => ({ ...prev, copied: true }));
      resetCopiedSoon();
    } catch {
      // Clipboard permission denied; the code stays visible for manual entry.
    }
  }, [resetCopiedSoon, state.userCode]);

  const login = useCallback(async () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    setState({ status: "connecting", copied: false });
    try {
      const data = await request<LoginResponse>("/login", { method: "POST" });
      setState({
        status: "pending",
        userCode: data.userCode,
        verificationUrl: data.verificationUrl,
        copied: false,
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error("Login failed.");
      setState({ status: "error", error: err.message, copied: false });
      onErrorRef.current?.(err);
    }
  }, []);

  const logout = useCallback(async () => {
    await request("/logout", { method: "POST" });
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    setState({ status: "unauthenticated", copied: false });
  }, []);

  useEffect(() => {
    let active = true;
    request<StatusResponse>("/session")
      .then((data) => {
        if (!active) return;
        if (data.status === "authenticated") {
          setState({ status: "authenticated", user: data.user, copied: false });
        } else {
          setState({ status: "unauthenticated", copied: false });
        }
      })
      .catch(() => {
        if (!active) return;
        setState({ status: "unauthenticated", copied: false });
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (state.status !== "pending") return () => {};

    let active = true;
    let requestInFlight = false;

    const tick = async () => {
      if (!active || requestInFlight) return;
      requestInFlight = true;
      try {
        const data = await request<StatusResponse>("/status");
        if (!active) return;
        if (data.status === "authenticated") {
          setState((prev) => ({ ...prev, status: "authenticated", user: data.user }));
          onAuthenticatedRef.current?.(data.user);
          return;
        }
        if (
          data.status === "unauthenticated" ||
          data.status === "expired" ||
          data.status === "error"
        ) {
          setState((prev) => ({ ...prev, status: data.status }));
          return;
        }
      } catch {
        // A transient polling failure is retried on the next interval.
      } finally {
        requestInFlight = false;
      }
    };

    const timer = setInterval(() => void tick(), POLL_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [state.status]);

  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
  }, []);

  return {
    ...state,
    login,
    logout,
    copyCode,
    isAuthenticated: state.status === "authenticated",
    isPending: state.status === "pending",
  };
}
