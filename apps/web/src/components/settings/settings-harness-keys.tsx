import { PROVIDER_LABELS } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Button } from "@autopr/ui/components/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@autopr/ui/components/dialog";
import { Input } from "@autopr/ui/components/input";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { useState, type FormEvent } from "react";

import { AnthropicLogo } from "#/components/icons/anthropic-logo";
import { OpenAILogo } from "#/components/icons/openai-logo";
import { CHATGPT_USAGE_URL } from "#/lib/chatgpt-usage";
import { fetchJson } from "#/lib/fetch-json";
import { HARNESS_STATUS_QUERY_KEY, useHarnessStatus, type HarnessKeyHints, type HarnessStatus } from "#/lib/model-providers";

const KEY_PAGES: Record<AgentProvider, string> = {
  anthropic: "https://platform.claude.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
};

export function SettingsHarnessKeys() {
  const status = useHarnessStatus(true, 0);
  return (
    <section aria-label="Model connections" className="divide-y divide-border/70">
      {AGENT_PROVIDERS.map((provider) => (
        <div key={provider} className="space-y-4 py-6 first:pt-0">
          <HarnessKeyRow provider={provider} keys={status.data?.keys} loading={status.isPending} />
          {provider === "openai" && status.data && !status.isPlaceholderData ? (
            <ChatGPTConnection status={status.data} />
          ) : null}
        </div>
      ))}
      {status.isError ? <p role="alert" className="py-3 text-sm text-destructive">{status.error.message}</p> : null}
      <p className="pt-4 text-xs text-muted-foreground">Credentials are encrypted and stay out of thread machines.</p>
    </section>
  );
}

function ChatGPTLogin({ accounts, disabled, hint }: { accounts?: HarnessStatus["chatgptAccounts"]; disabled: boolean; hint: string }) {
  const [selected, setSelected] = useState<string>();
  const account = selected ?? accounts?.[0]?.clientId;
  return (
    <form method="post" action={account ? `/api/harness/chatgpt?account=${encodeURIComponent(account)}` : "/api/harness/chatgpt"}
      className="space-y-3 text-[13px]">
      {accounts?.length ? (
        <select aria-label="ChatGPT account" className="max-w-full rounded-md border bg-background px-2 py-1.5"
          value={account} onChange={(event) => setSelected(event.target.value)}>
          {accounts.map(({ clientId, label }) => <option key={clientId} value={clientId}>{label}</option>)}
          <option value="">Use another account or workspace</option>
        </select>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button data-oai-siwc-button="" type="submit" disabled={disabled} className="h-9 bg-white px-4 text-black hover:bg-white/90">
          <OpenAILogo className="size-4" /> Continue with ChatGPT
        </Button>
        <p className="text-muted-foreground">{hint}</p>
      </div>
    </form>
  );
}

function ChatGPTConnection({ status }: { status: HarnessStatus }) {
  const { chatgpt: state, chatgptLogin, chatgptAccount, chatgptAccounts } = status;
  const keyHint = status.keys.openai?.hint;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const result = useRouterState({
    select: (router) => new URLSearchParams(router.location.searchStr).get("chatgpt"),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const usingKey = state === "standby";
  const hint = state === "unavailable" ? "Can’t load your models. Reconnect ChatGPT."
    : keyHint ? "Connecting switches new GPT runs to your plan." : "Use your ChatGPT plan or credits for GPT runs.";

  async function change(source: "key" | "chatgpt" | "disconnect") {
    setBusy(true);
    setError(undefined);
    try {
      if (source === "disconnect") {
        const { revoked } = await fetchJson<{ revoked: boolean }>("/api/harness/chatgpt", {
          method: "DELETE", errorMessage: "Could not disconnect ChatGPT.",
        });
        if (!revoked) setError("Disconnected here. Check ChatGPT settings to finish revoking access.");
      } else {
        await fetchJson("/api/harness/chatgpt", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source }),
          errorMessage: "Could not change how GPT runs are billed.",
        });
      }
      await queryClient.invalidateQueries({ queryKey: HARNESS_STATUS_QUERY_KEY });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update ChatGPT.");
    } finally {
      setBusy(false);
    }
  }

  if (!state) return error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null;

  return (
    <div className="space-y-4">
      {result === "welcome" && state === "connected" ? (
        <Dialog open onOpenChange={(open) => {
          if (!open) void navigate({ to: ".", search: (prev) => ({ ...prev, chatgpt: undefined }), replace: true });
        }}>
          <DialogContent animated={false} showCloseButton={false}>
            <DialogTitle>You’re using your ChatGPT plan</DialogTitle>
            <DialogDescription>Eligible GPT runs and reviews use your plan or credits.</DialogDescription>
            <DialogFooter className="items-center sm:justify-between">
              <a className="underline underline-offset-4" href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">Manage usage in ChatGPT</a>
              <DialogClose render={<Button />}>Got it</DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {chatgptLogin && (state === "available" || state === "unavailable") ? (
        <ChatGPTLogin accounts={chatgptAccounts} disabled={busy} hint={hint} />
      ) : null}
      {state !== "available" ? (
        <div className="space-y-3 border-t border-border/70 pt-4 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">
                {!chatgptLogin || state === "unavailable" ? "ChatGPT unavailable" : state === "limited" ? "ChatGPT paused" : "ChatGPT connected"}
              </h3>
              {chatgptAccount ? <p className="break-all text-muted-foreground">{chatgptAccount}</p> : null}
              {!chatgptLogin ? (
                <p role="alert">Disconnect this old connection to use a new sign-in or API key.</p>
              ) : state === "limited" ? (
                <p role="alert">Usage limit reached. Check your plan or app limit before resuming.</p>
              ) : (
                <p className="text-muted-foreground">
                  {state === "connected" && !keyHint ? "GPT runs use your ChatGPT plan or credits." : "View usage and limits in ChatGPT."}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <a className="inline-flex items-center gap-1 underline underline-offset-4" href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">
                Manage usage <ArrowUpRight className="size-3.5" aria-hidden />
              </a>
              {chatgptLogin && state === "limited" ? (
                <Button type="button" size="sm" disabled={busy} onClick={() => void change("chatgpt")}>Resume</Button>
              ) : null}
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void change("disconnect")}>Disconnect</Button>
            </div>
          </div>
          {keyHint ? (
            <>
              <fieldset disabled={busy} className="flex flex-wrap gap-x-4 gap-y-2">
                <legend className="mb-2 font-medium">Use for new GPT runs</legend>
                {(["chatgpt", "key"] as const).map((source) => (
                  <label key={source} className="flex cursor-pointer items-center gap-2">
                    <input type="radio" className="size-4 accent-foreground" name="openai-source"
                      disabled={source === "chatgpt" && !chatgptLogin}
                      checked={source === "key" ? usingKey : !usingKey} onChange={() => void change(source)} />
                    {source === "key" ? "OpenAI API key" : "ChatGPT plan"}
                  </label>
                ))}
              </fieldset>
              <p className="text-xs text-muted-foreground">
                {usingKey ? "Removing your key switches new GPT runs to ChatGPT." : "Disconnecting ChatGPT switches new GPT runs to your saved key."}
              </p>
            </>
          ) : null}
        </div>
      ) : null}
      {result === "consent" ? (
        <p role="alert" className="text-sm">Plan access wasn’t granted. Continue with ChatGPT to enable it or use an API key.</p>
      ) : null}
      {result === "failed" || error ? (
        <p role="alert" className="text-sm text-destructive">{error ?? "ChatGPT wasn’t connected. Try again and allow access to your plan."}</p>
      ) : null}
    </div>
  );
}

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
      await fetchJson("/api/harness/keys", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        errorMessage: method === "PUT" ? "Could not save the key." : "Could not remove the key.",
      });
      await queryClient.invalidateQueries({ queryKey: HARNESS_STATUS_QUERY_KEY });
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
    <form onSubmit={save} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-medium tracking-tight text-foreground">
          <Logo className="size-5" /> {label}
        </h2>
        <div className="text-[13px] text-muted-foreground">
          {saved ? `API key ending in ${saved.hint}` : loading ? "Checking for a saved key…" : (
            <a className="inline-flex items-center gap-1 underline-offset-4 hover:underline" href={KEY_PAGES[provider]} target="_blank" rel="noreferrer">
              Get an API key <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${label} API key`}
          placeholder={saved ? "Paste a new key to replace it" : `Paste your ${label} API key`}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          disabled={busy}
          className="min-w-40 flex-1 text-sm"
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
