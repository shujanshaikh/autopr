import { MODEL_PROVIDERS, PROVIDER_KINDS } from "@autopr/backend/convex/lib/modelProviders";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Button } from "@autopr/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@autopr/ui/components/collapsible";
import { Input } from "@autopr/ui/components/input";
import { useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { ArrowUpRight, ChevronDown } from "@autopr/ui/components/icons";
import { useState, type FormEvent, type ReactNode } from "react";

import { ProviderLogo } from "#/components/icons/provider-logo";
import { ChatGPTLogin, CodexLimits } from "#/components/settings/chatgpt-device";
import { CHATGPT_USAGE_URL, CODEX_USAGE_URL } from "#/lib/chatgpt-usage";
import { fetchJson } from "#/lib/fetch-json";
import { HARNESS_STATUS_QUERY_KEY, useHarnessStatus, type HarnessStatus } from "#/lib/model-providers";

const SEARCH_ABOVE = 8;

export function SettingsHarnessKeys() {
  const status = useHarnessStatus(true, 0);
  const keys = status.data?.keys;
  const plan = status.data?.chatgpt;
  const connected = AGENT_PROVIDERS.filter((provider) =>
    keys?.[provider] || (provider === "openai" && plan && plan !== "available"));
  const chatgpt = plan ? (
    <ChatGPTConnection device={Boolean(status.data?.chatgptDevice)} state={plan} keyHint={keys?.openai?.hint} />
  ) : null;
  return (
    <section aria-label="Model connections" className="space-y-8">
      {connected.length > 0 ? (
        <div className="divide-y divide-border/70">
          {connected.map((provider) => (
            <div key={provider} className="space-y-4 py-6 first:pt-0">
              <HarnessKeyRow provider={provider} hint={keys?.[provider]?.hint} />
              {provider === "openai" ? chatgpt : null}
            </div>
          ))}
        </div>
      ) : null}
      {status.isPending ? <p className="text-[13px] text-muted-foreground">Checking for saved keys…</p> : (
        <AddProvider providers={AGENT_PROVIDERS.filter((provider) => !connected.includes(provider))} chatgpt={chatgpt} />
      )}
      {status.isError ? <p role="alert" className="text-sm text-destructive">{status.error.message}</p> : null}
      <p className="text-xs text-muted-foreground">Credentials are encrypted and stay out of thread machines.</p>
    </section>
  );
}

function AddProvider({ providers, chatgpt }: { providers: readonly AgentProvider[]; chatgpt: ReactNode }) {
  const chatgptFailed = useRouterState({
    select: (router) => new URLSearchParams(router.location.searchStr).get("chatgpt") === "failed",
  });
  const [open, setOpen] = useState<AgentProvider | undefined>(chatgptFailed ? "openai" : undefined);
  const [search, setSearch] = useState("");
  if (providers.length === 0) return null;
  const wanted = search.trim().toLowerCase();
  const found = providers.filter((provider) => MODEL_PROVIDERS[provider].label.toLowerCase().includes(wanted));
  const groups = (Object.keys(PROVIDER_KINDS) as (keyof typeof PROVIDER_KINDS)[]).flatMap((kind) => {
    const members = found.filter((provider) => MODEL_PROVIDERS[provider].kind === kind);
    return members.length > 0 ? [{ kind, members }] : [];
  });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-medium tracking-tight text-foreground">Add a provider</h2>
        {providers.length > SEARCH_ABOVE ? (
          <Input
            type="search"
            aria-label="Search providers"
            placeholder="Search providers"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="w-full text-sm sm:w-56"
          />
        ) : null}
      </div>
      {groups.map(({ kind, members }) => (
        <div key={kind} className="space-y-1.5">
          {groups.length > 1 || wanted ? <h3 className="text-[13px] text-muted-foreground">{PROVIDER_KINDS[kind]}</h3> : null}
          <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70">
            {members.map((provider) => (
              <Collapsible key={provider} open={open === provider} onOpenChange={(next) => setOpen(next ? provider : undefined)}>
                <CollapsibleTrigger className="group flex h-11 w-full items-center gap-2.5 px-3.5 text-left text-sm text-foreground outline-none transition-colors hover:bg-muted/55 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45">
                  <ProviderLogo provider={provider} className="size-4.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{MODEL_PROVIDERS[provider].label}</span>
                  {provider === "openai" && chatgpt ? <span className="text-[13px] text-muted-foreground">API key or ChatGPT plan</span> : null}
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-180" aria-hidden />
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="space-y-4 px-3.5 pt-3 pb-4">
                    <HarnessKeyForm provider={provider} />
                    {provider === "openai" ? chatgpt : null}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            ))}
          </div>
        </div>
      ))}
      {found.length === 0 ? <p className="text-[13px] text-muted-foreground">No provider matches “{search.trim()}”.</p> : null}
    </div>
  );
}

function ChatGPTConnection({ device, state, keyHint }: { device: boolean; state: NonNullable<HarnessStatus["chatgpt"]>; keyHint?: string }) {
  const queryClient = useQueryClient();
  const failed = useRouterState({
    select: (router) => new URLSearchParams(router.location.searchStr).get("chatgpt") === "failed",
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
        if (!revoked) setError(device ? "Disconnected here. Review active sessions in ChatGPT security settings."
          : "Disconnected here. Remove Autopr in ChatGPT settings to finish revoking access.");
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

  return (
    <div className="space-y-4">
      {state === "available" || state === "unavailable" ? (
        <ChatGPTLogin device={device} disabled={busy} hint={hint} />
      ) : null}
      {state !== "available" ? (
        <div className="space-y-3 border-t border-border/70 pt-4 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">
                {state === "limited" ? "ChatGPT paused" : state === "unavailable" ? "ChatGPT unavailable" : "ChatGPT connected"}
              </h3>
              {state === "limited" ? (
                <p role="alert">Usage limit reached. Check your plan or app limit before resuming.</p>
              ) : (
                <p className="text-muted-foreground">
                  {state === "connected" && !keyHint ? "GPT runs use your ChatGPT plan or credits." : "View usage and limits in ChatGPT."}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <a className="inline-flex items-center gap-1 underline underline-offset-4" href={device ? CODEX_USAGE_URL : CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">
                Manage usage <ArrowUpRight className="size-3.5" aria-hidden />
              </a>
              {state === "limited" ? (
                <Button type="button" size="sm" disabled={busy} onClick={() => void change("chatgpt")}>Resume</Button>
              ) : null}
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void change("disconnect")}>Disconnect</Button>
            </div>
          </div>
          {device ? <CodexLimits /> : null}
          {keyHint ? (
            <>
              <fieldset disabled={busy} className="flex flex-wrap gap-x-4 gap-y-2">
                <legend className="mb-2 font-medium">Use for new GPT runs</legend>
                {(["chatgpt", "key"] as const).map((source) => (
                  <label key={source} className="flex cursor-pointer items-center gap-2">
                    <input type="radio" className="size-4 accent-foreground" name="openai-source"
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
      {failed || error ? (
        <p role="alert" className="text-sm text-destructive">{error ?? "ChatGPT wasn’t connected. Try again and allow access to your plan."}</p>
      ) : null}
    </div>
  );
}

function KeyPageLink({ provider }: { provider: AgentProvider }) {
  const { keyPage } = MODEL_PROVIDERS[provider];
  if (!keyPage) return null;
  return (
    <a
      className="inline-flex items-center gap-1 text-[13px] text-muted-foreground underline-offset-4 hover:underline"
      href={keyPage}
      target="_blank"
      rel="noreferrer"
    >
      Get an API key <ArrowUpRight className="size-3.5" aria-hidden />
    </a>
  );
}

function HarnessKeyRow({ provider, hint }: { provider: AgentProvider; hint?: string }) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-medium tracking-tight text-foreground">
          <ProviderLogo provider={provider} className="size-5" /> {MODEL_PROVIDERS[provider].label}
        </h2>
        {hint ? <div className="text-[13px] text-muted-foreground">API key ending in {hint}</div> : <KeyPageLink provider={provider} />}
      </div>
      <HarnessKeyForm provider={provider} saved={Boolean(hint)} />
    </div>
  );
}

function HarnessKeyForm({ provider, saved }: { provider: AgentProvider; saved?: boolean }) {
  const { label, fields = {} } = MODEL_PROVIDERS[provider];
  const queryClient = useQueryClient();
  const [value, setValue] = useState("");
  const [details, setDetails] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const incomplete = !value.trim() || Object.entries(fields).some(([name, field]) => !field.optional && !details[name]?.trim());

  async function send(method: "PUT" | "DELETE", body: { name: AgentProvider; key?: string; details?: Record<string, string> }) {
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
      setDetails({});
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!incomplete) void send("PUT", { name: provider, key: value, details });
  }

  return (
    <form onSubmit={save} className="space-y-3">
      {Object.entries(fields).map(([name, field]) => (
        <label key={name} className="block space-y-1.5 text-[13px] text-muted-foreground">
          <span>{field.label}{field.optional ? " (optional)" : ""}</span>
          <Input
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder={field.placeholder}
            value={details[name] ?? ""}
            onChange={(event) => setDetails((current) => ({ ...current, [name]: event.target.value }))}
            disabled={busy}
            className="text-sm text-foreground"
          />
        </label>
      ))}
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
        <div className="flex items-center gap-3">
          <Button type="submit" className="h-9 px-4" disabled={busy || incomplete}>{saved ? "Replace" : "Save"}</Button>
          {saved === undefined ? <KeyPageLink provider={provider} /> : null}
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
