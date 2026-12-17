import { Button } from "@autopr/ui/components/button";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";

import { OpenAILogo } from "#/components/icons/openai-logo";
import type { DeviceChallenge, PlanWindow } from "#/lib/chatgpt-usage";
import { fetchJson } from "#/lib/fetch-json";
import { HARNESS_STATUS_QUERY_KEY } from "#/lib/model-providers";

function deviceRequest<T>(action: "start" | "poll" | "cancel", id?: string, signal?: AbortSignal) {
  return fetchJson<T>("/api/harness/chatgpt", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, id }), ...(signal ? { signal } : {}),
    errorMessage: "Could not connect to ChatGPT. Try again.",
  });
}

export function ChatGPTLogin({ device, disabled, hint }: { device: boolean; disabled: boolean; hint: string }) {
  const client = useQueryClient();
  const [step, setStep] = useState<"idle" | "consent" | "starting" | DeviceChallenge>("idle");
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (typeof step === "string") return;
    const { interval, id, expiresAt } = step;
    const controller = new AbortController();
    const { signal } = controller;
    const delay = Math.max(2, interval) * 1000;
    let timer = window.setTimeout(poll, delay);
    async function poll() {
      try {
        if (Date.now() >= expiresAt) throw new Error("The code expired. Request a new code.");
        const result = await deviceRequest<{ connected: boolean }>("poll", id, signal);
        if (signal.aborted) return;
        if (!result.connected) {
          timer = window.setTimeout(poll, delay);
          return;
        }
        await client.invalidateQueries({ queryKey: HARNESS_STATUS_QUERY_KEY });
        setStep("idle");
      } catch (cause) {
        if (signal.aborted) return;
        setError(cause instanceof Error ? cause.message : "Sign-in failed. Request a new code.");
        setStep("consent");
      }
    }
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [client, step]);

  async function start() {
    setStep("starting");
    setError(undefined);
    setCopied(false);
    try {
      setStep(await deviceRequest<DeviceChallenge>("start"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start sign-in.");
      setStep("consent");
    }
  }

  function cancel() {
    setStep("idle");
    setError(undefined);
    if (typeof step === "object") {
      void deviceRequest("cancel", step.id).finally(() => client.invalidateQueries({ queryKey: HARNESS_STATUS_QUERY_KEY }))
        .catch(() => setError("Could not confirm cancellation. Check your connection before retrying."));
    }
  }

  if (step === "idle") {
    return (
      <form method="post" action="/api/harness/chatgpt" className="flex flex-wrap items-center gap-x-3 gap-y-2"
        onSubmit={(event) => {
          if (!device) return;
          event.preventDefault();
          setStep("consent");
        }}>
        <Button data-oai-siwc-button="" type="submit" disabled={disabled} className="h-9 bg-white px-4 text-black hover:bg-white/90">
          <OpenAILogo className="size-4" /> Continue with ChatGPT
        </Button>
        <p className="text-[13px] text-muted-foreground">{hint}</p>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      </form>
    );
  }

  return (
    <div className="space-y-3 border-t border-border/70 pt-4 text-[13px] leading-relaxed">
      {typeof step === "string" ? (
        <>
          <h3 className="text-sm font-medium">Connect ChatGPT through Codex</h3>
          <p>Autopr encrypts and stores your Codex credentials. Cloud agents send prompts and files to OpenAI and can use your plan or credits until you disconnect.</p>
          <p className="text-muted-foreground">Use the same verified email for ChatGPT and Autopr. Enable device code login in ChatGPT security settings.</p>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" disabled={step === "starting"} onClick={() => void start()}>
              {step === "starting" ? "Requesting code…" : "Get sign-in code"}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={step === "starting"} onClick={cancel}>Cancel</Button>
          </div>
        </>
      ) : (
        <>
          <h3 role="status" className="text-sm font-medium">Waiting for approval in ChatGPT</h3>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" aria-label={copied ? "Code copied" : "Copy sign-in code"}
              className="flex cursor-pointer items-center gap-2 font-mono text-lg tracking-wider select-all"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(step.userCode);
                  setCopied(true);
                } catch {
                  setError("Select the code to copy it manually.");
                }
              }}>
              {step.userCode} {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
            </button>
            <a className="inline-flex items-center gap-1 underline underline-offset-4" href={step.verificationUrl} target="_blank" rel="noreferrer">
              Open ChatGPT <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
            <Button type="button" variant="ghost" size="sm" onClick={cancel}>Cancel</Button>
          </div>
          <p className="text-muted-foreground">Enter this code only at auth.openai.com. Keep this window open. The code expires in 15 minutes.</p>
        </>
      )}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}

export function CodexLimits() {
  const userId = useAuth().user?.id;
  const query = useQuery({
    queryKey: [...HARNESS_STATUS_QUERY_KEY, userId, "codex-usage"],
    queryFn: ({ signal }) => fetchJson<PlanWindow[]>("/api/harness/chatgpt?usage", { signal }),
    enabled: Boolean(userId),
    retry: false,
    refetchInterval: 60_000,
    gcTime: 0,
  });
  if (query.isPending) return <p role="status">Checking limits…</p>;
  if (query.isError || !query.data.length) return <p className="text-muted-foreground">Remaining limits unavailable. Check usage in ChatGPT.</p>;
  return (
    <dl className="flex flex-wrap gap-x-8 gap-y-3">
      {query.data.map(({ label, remaining, resetAt }) => (
        <div key={label} className="grid grid-cols-[auto_auto] items-center gap-x-3 gap-y-1">
          <dt>{label} left</dt>
          <dd className="flex items-center gap-2 tabular-nums">
            <span aria-hidden className="flex h-3 gap-0.5">
              {Array.from({ length: 10 }, (_, i) => (
                <span key={i} className="w-1 rounded-[1px] bg-foreground/20">
                  <span className="block h-full bg-foreground" style={{ width: `${Math.max(0, Math.min(100, remaining * 10 - i * 100))}%` }} />
                </span>
              ))}
            </span>
            {Number(remaining.toFixed(1))}%
          </dd>
          {resetAt ? (
            <dd className="col-span-2 text-xs text-muted-foreground">
              Resets {new Date(resetAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}
            </dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}
