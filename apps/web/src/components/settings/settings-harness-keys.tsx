import { PROVIDER_LABELS } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Button } from "@autopr/ui/components/button";
import { Input } from "@autopr/ui/components/input";
import { useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";

import { AnthropicLogo } from "#/components/icons/anthropic-logo";
import { OpenAILogo } from "#/components/icons/openai-logo";
import { fetchJson } from "#/lib/fetch-json";
import { HARNESS_STATUS_QUERY_KEY, useHarnessStatus, type HarnessKeyHints, type HarnessStatus } from "#/lib/model-providers";

const KEY_PAGES: Record<AgentProvider, string> = {
  anthropic: "https://platform.claude.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
};

export function SettingsHarnessKeys() {
  const status = useHarnessStatus(true);
  const plan = status.data?.chatgpt;
  const failed = useRouterState({
    select: (state) => new URLSearchParams(state.location.searchStr).get("chatgpt") === "failed",
  });
  return (
    <section aria-label="Model connections" className="flex flex-col gap-4">
      {failed ? (
        <p role="alert" className="text-sm text-destructive">ChatGPT wasn’t connected. Try again and allow access to your plan.</p>
      ) : null}
      {plan ? <ChatGPTConnection state={plan} keyHint={status.data?.keys.openai?.hint} /> : null}
      {AGENT_PROVIDERS.map((provider) => (
        provider === "openai" && (plan === "connected" || plan === "unavailable") ? null : (
          <div key={provider} className="overflow-hidden rounded-lg border border-border/70 bg-card/40">
            <HarnessKeyRow provider={provider} keys={status.data?.keys} loading={status.isPending} />
          </div>
        )
      ))}
      <p className="text-xs text-muted-foreground">Credentials are encrypted and stay out of thread machines.</p>
      {status.isError ? <p role="alert" className="text-xs text-destructive">{status.error.message}</p> : null}
    </section>
  );
}

function ChatGPTConnection({ state, keyHint }: { state: NonNullable<HarnessStatus["chatgpt"]>; keyHint?: string }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const connected = state !== "available";

  async function disconnect() {
    setBusy(true);
    setError(undefined);
    try {
      const { revoked } = await fetchJson<{ revoked: boolean }>("/api/harness/chatgpt", {
        method: "DELETE", errorMessage: "Could not disconnect ChatGPT.",
      });
      if (!revoked) setError("Disconnected here. Remove Autopr in ChatGPT settings to finish revoking access.");
      await queryClient.invalidateQueries({ queryKey: HARNESS_STATUS_QUERY_KEY });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not disconnect ChatGPT.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form method="post" action="/api/harness/chatgpt" className="space-y-3 border-b border-border/70 pb-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-52 flex-1 space-y-1">
          <h2 className="text-base font-medium tracking-tight">{connected ? "ChatGPT plan" : "Use your ChatGPT plan"}</h2>
          <p className="text-sm text-muted-foreground">
            {state === "unavailable" ? "Can’t load your models. Reconnect ChatGPT."
              : connected ? "GPT runs use your plan or available credits."
              : "Run GPT agents with ChatGPT Plus or Pro."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {state !== "connected" ? (
            <Button data-oai-siwc-button="" type="submit" disabled={busy} className="h-9 bg-white px-4 text-black hover:bg-white/90">
              <OpenAILogo className="size-4" /> Continue with ChatGPT
            </Button>
          ) : (
            <a className="text-sm underline underline-offset-2" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage usage</a>
          )}
          {connected ? (
            <Button type="button" variant="outline" className="h-9 px-4" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
          ) : null}
        </div>
      </div>
      {keyHint ? (
        <p className="text-xs text-muted-foreground">
          {connected ? `Disconnecting switches GPT runs back to your key ending in ${keyHint}.` : "Connecting pauses use of your OpenAI API key."}
        </p>
      ) : null}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </form>
  );
}

const MODEL_FAMILIES: Record<AgentProvider, string> = { anthropic: "Claude models", openai: "GPT models" };

function HarnessKeyRow({ provider, keys, loading }: { provider: AgentProvider; keys?: HarnessKeyHints; loading: boolean }) {
  const label = PROVIDER_LABELS[provider];
  const saved = keys?.[provider];
  const queryClient = useQueryClient();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function send(method: "PUT" | "DELETE", body: Record<string, string>) {
    setBusy(true);
    setError(undefined);
    try {
      const result = await fetchJson<Pick<HarnessStatus, "keys">>("/api/harness/keys", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        errorMessage: method === "PUT" ? "Could not save the key." : "Could not remove the key.",
      });
      queryClient.setQueriesData<HarnessStatus>({ queryKey: HARNESS_STATUS_QUERY_KEY }, (current) =>
        current ? { ...current, keys: result.keys } : current);
      void queryClient.invalidateQueries({ queryKey: HARNESS_STATUS_QUERY_KEY });
      setValue("");
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (value.trim()) void send("PUT", { name: provider, key: value });
  }

  const Logo = provider === "anthropic" ? AnthropicLogo : OpenAILogo;
  return (
    <form onSubmit={save} className="space-y-4 p-5">
      <div className="flex items-start gap-3">
        <Logo className="mt-0.5 size-5 shrink-0 text-foreground" />
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-medium tracking-tight text-foreground">{label}</h2>
          <p className="text-sm text-muted-foreground">
            {saved
              ? `${MODEL_FAMILIES[provider]} run on your key ending in ${saved.hint}.`
              : loading
                ? "Checking for a saved key."
                : <>{MODEL_FAMILIES[provider]} can use an {label} API key. <a className="underline underline-offset-2" href={KEY_PAGES[provider]} target="_blank" rel="noreferrer">Get one</a>.</>}
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-2 min-[480px]:flex-row">
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${label} API key`}
          placeholder={saved ? "Paste a new key to replace it" : provider === "anthropic" ? "sk-ant-…" : "sk-…"}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          disabled={busy}
          className="min-w-0 flex-1 font-mono text-sm"
        />
        <div className="flex gap-2">
          <Button type="submit" className="h-9 px-4" disabled={busy || !value.trim()}>{saved ? "Replace" : "Save"}</Button>
          {saved ? (
            <Button type="button" variant="outline" className="h-9 px-4" disabled={busy} onClick={() => void send("DELETE", { name: provider })}>
              Remove
            </Button>
          ) : null}
        </div>
      </div>
      {error ? <p role="alert" className="text-xs leading-relaxed text-destructive">{error}</p> : null}
    </form>
  );
}
