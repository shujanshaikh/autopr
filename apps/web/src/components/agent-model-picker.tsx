import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@autopr/ui/components/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@autopr/ui/components/popover";
import { cn } from "@autopr/ui/lib/utils";
import { ChevronDown, Plus, Star } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";

import { ClaudeLogo } from "#/components/icons/claude-logo";
import { OpenAILogo } from "#/components/icons/openai-logo";
import { GrokLogo } from "#/components/icons/grok-logo";
import { useFavoriteModels } from "#/lib/favorite-models";
import {
  formatAgentModelLabel,
  getAgentContextLimit,
  type AgentModelOption,
} from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, getProjectReasoningEfforts, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import {
  formatReasoningEffort,
  type CodexReasoningEffort,
} from "@autopr/backend/convex/lib/codexModels";

const PROVIDER_DETAILS = {
  "openai-codex": {
    label: "ChatGPT / Codex",
    shortLabel: "Codex",
  },
  xai: {
    label: "SuperGrok",
    shortLabel: "Grok",
  },
  anthropic: {
    label: "Anthropic API",
    shortLabel: "Claude",
  },
} satisfies Record<AgentProvider, { label: string; shortLabel: string }>;

const FAVORITE_PREFIX = "favorite:";
const groupHeadingClassName = "p-0 pt-1 **:[[cmdk-group-heading]]:flex **:[[cmdk-group-heading]]:items-center **:[[cmdk-group-heading]]:gap-1.5 **:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:pb-1 **:[[cmdk-group-heading]]:pt-2 **:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-normal **:[[cmdk-group-heading]]:text-muted-foreground";

type Reasoning = {
  efforts: readonly CodexReasoningEffort[];
  value: CodexReasoningEffort | undefined;
  onValueChange: (value: CodexReasoningEffort) => void;
};

export function AgentModelPicker({
  models,
  value,
  onValueChange,
  disabled = false,
  compact = false,
  triggerClassName,
  reasoning,
}: {
  models: readonly AgentModelOption[];
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  compact?: boolean;
  triggerClassName?: string;
  reasoning?: Reasoning;
}) {
  const { favoriteKeys, toggleFavorite } = useFavoriteModels();
  const selectedModel = models.find((model) => model.key === value);
  const favoriteModels = favoriteKeys.flatMap((key) => models.find((model) => model.key === key) ?? []);
  const availableProviders = AGENT_PROVIDERS.filter((provider) =>
    models.some((model) => model.provider === provider));
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(value);
  const listRef = useRef<HTMLDivElement>(null);
  const highlightedKey = highlighted.startsWith(FAVORITE_PREFIX) ? highlighted.slice(FAVORITE_PREFIX.length) : highlighted;
  const activeModel = models.find((model) => model.key === highlightedKey) ?? selectedModel;
  const activeSection = highlighted.startsWith(FAVORITE_PREFIX) ? "favorites" : activeModel?.provider;
  const selectedLabel = formatAgentModelLabel(selectedModel);
  const reasoningLabel = reasoning?.value && reasoning.efforts.length > 0
    ? formatReasoningEffort(reasoning.value)
    : undefined;

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) setHighlighted(value);
  }

  function selectModel(model: AgentModelOption) {
    onValueChange(model.key);
    setOpen(false);
  }

  function jumpTo(section: AgentProvider | "favorites") {
    const first = section === "favorites"
      ? favoriteModels[0] && `${FAVORITE_PREFIX}${favoriteModels[0].key}`
      : models.find((model) => model.provider === section)?.key;
    if (first) setHighlighted(first);
    listRef.current?.querySelector(`[data-model-section="${section}"]`)?.scrollIntoView({ block: "start" });
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        type="button"
        disabled={disabled}
        aria-label={`Choose model, currently ${selectedLabel}${reasoningLabel ? ` with ${reasoningLabel} reasoning` : ""}`}
        className={cn(
          "group/model-trigger inline-flex min-w-0 shrink items-center gap-1.5 rounded-[10px] text-muted-foreground transition-colors outline-none hover:bg-muted/65 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-45",
          compact ? "h-7 max-w-52 px-1.5 text-xs font-medium" : "h-8 max-w-60 px-2 text-sm font-semibold",
          triggerClassName,
        )}
      >
        <ProviderLogo provider={selectedModel?.provider} className="size-4 shrink-0" />
        <span className="min-w-0 truncate text-foreground/90">{selectedLabel}</span>
        {reasoningLabel ? <span className="shrink-0 text-muted-foreground/70">{reasoningLabel}</span> : null}
        <ChevronDown
          className="size-3.5 shrink-0 opacity-60 transition-transform group-aria-expanded/model-trigger:rotate-180"
          aria-hidden="true"
        />
      </PopoverTrigger>

      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        className="flex max-h-(--available-height) w-auto max-w-[calc(100vw-1.5rem)] flex-col-reverse items-stretch gap-2 border-0 bg-transparent p-0 shadow-none ring-0 md:max-h-none md:flex-row md:items-start"
      >
        <div className="flex h-[22rem] min-h-40 w-[min(24rem,calc(100vw-1.5rem))] shrink overflow-hidden md:shrink-0 rounded-[var(--radius-xl)] border border-border/70 bg-popover shadow-xl">
          <div role="group" aria-label="Model providers" className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border/70 bg-muted/35 py-2">
            {favoriteModels.length > 0 ? (
              <RailButton label="Favorites" active={activeSection === "favorites"} onClick={() => jumpTo("favorites")}>
                <Star className="size-4" aria-hidden="true" />
              </RailButton>
            ) : null}
            {availableProviders.map((provider) => (
              <RailButton
                key={provider}
                label={PROVIDER_DETAILS[provider].label}
                active={activeSection === provider}
                onClick={() => jumpTo(provider)}
              >
                <ProviderLogo provider={provider} className="size-4" />
              </RailButton>
            ))}
          </div>

          <Command value={highlighted} onValueChange={setHighlighted} className="min-w-0 flex-1 rounded-none bg-transparent">
            <div className="border-b border-border/70 p-1.5">
              <CommandInput placeholder="Search models" className="h-8 text-sm" />
            </div>
            <CommandList ref={listRef} className="minimal-scrollbar max-h-none min-h-0 flex-1 px-1.5 pb-1.5">
              <CommandEmpty className="px-4 py-10 text-center text-sm text-muted-foreground">No matching models</CommandEmpty>
              {favoriteModels.length > 0 ? (
                <CommandGroup
                  data-model-section="favorites"
                  heading={<><Star className="size-3" aria-hidden="true" />Favorites</>}
                  className={groupHeadingClassName}
                >
                  {favoriteModels.map((model) => (
                    <ModelRow
                      key={model.key}
                      model={model}
                      itemValue={`${FAVORITE_PREFIX}${model.key}`}
                      selected={model.key === value}
                      favorite
                      onSelect={selectModel}
                    />
                  ))}
                </CommandGroup>
              ) : null}
              {availableProviders.map((provider) => (
                <CommandGroup
                  key={provider}
                  data-model-section={provider}
                  heading={<><ProviderLogo provider={provider} className="size-3" />{PROVIDER_DETAILS[provider].label}</>}
                  className={groupHeadingClassName}
                >
                  {models.filter((model) => model.provider === provider).map((model) => (
                    <ModelRow
                      key={model.key}
                      model={model}
                      itemValue={model.key}
                      selected={model.key === value}
                      favorite={favoriteKeys.includes(model.key)}
                      onSelect={selectModel}
                    />
                  ))}
                </CommandGroup>
              ))}
            </CommandList>
          </Command>
        </div>

        {activeModel ? (
          <ModelDetails
            model={activeModel}
            selected={activeModel.key === value}
            favorite={favoriteKeys.includes(activeModel.key)}
            reasoning={activeModel.key === value ? reasoning : undefined}
            onToggleFavorite={() => toggleFavorite(activeModel.key, !favoriteKeys.includes(activeModel.key))}
          />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function RailButton({ label, active, onClick, children }: { label: string; active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={onClick}
      className={cn(
        "inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-background/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45",
        active && "bg-background text-foreground shadow-sm",
      )}
    >
      {children}
    </button>
  );
}

function ModelRow({
  model,
  itemValue,
  selected,
  favorite,
  onSelect,
}: {
  model: AgentModelOption;
  itemValue: string;
  selected: boolean;
  favorite: boolean;
  onSelect: (model: AgentModelOption) => void;
}) {
  return (
    <CommandItem
      value={itemValue}
      keywords={[model.label, model.modelId, PROVIDER_DETAILS[model.provider].label]}
      data-checked={selected ? "true" : "false"}
      onSelect={() => onSelect(model)}
      className="h-9 gap-2.5 rounded-lg px-2 text-[13px] data-selected:bg-muted/80"
    >
      <ProviderLogo provider={model.provider} className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-foreground">{model.label}</span>
      {favorite ? <Star className="size-3 fill-current text-muted-foreground/70" aria-label="Favorite" /> : null}
    </CommandItem>
  );
}

function ModelDetails({
  model,
  selected,
  favorite,
  reasoning,
  onToggleFavorite,
}: {
  model: AgentModelOption;
  selected: boolean;
  favorite: boolean;
  reasoning?: Reasoning;
  onToggleFavorite: () => void;
}) {
  const efforts = getProjectReasoningEfforts(model);

  return (
    <section
      aria-label={`${model.label} details`}
      className="relative w-[min(24rem,calc(100vw-1.5rem))] shrink-0 overflow-hidden rounded-[var(--radius-xl)] border border-border/70 bg-popover shadow-xl md:w-72"
    >
      <div aria-hidden="true" className="model-card-dots pointer-events-none absolute inset-x-0 top-0 h-20" />
      <div className="relative space-y-2.5 px-3.5 pt-3 pb-3">
        <div className="flex items-center gap-2">
          <ProviderLogo provider={model.provider} className="size-4 shrink-0" />
          <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{model.label}</h3>
          {selected ? <span className="shrink-0 text-[11px] text-muted-foreground">In use</span> : null}
        </div>
        <dl className="space-y-1.5 text-[13px]">
          <DetailRow label="Provider" value={PROVIDER_DETAILS[model.provider].label} />
          <DetailRow label="Context" value={formatContextLimit(getAgentContextLimit(model))} />
          {efforts.length > 0 && !(reasoning && reasoning.efforts.length > 0) ? (
            <DetailRow
              label="Reasoning"
              value={efforts.length === 1
                ? formatReasoningEffort(efforts[0]!)
                : `${formatReasoningEffort(efforts[0]!)} – ${formatReasoningEffort(efforts.at(-1)!)}`}
            />
          ) : null}
        </dl>
      </div>
      {reasoning && reasoning.efforts.length > 0 ? (
        <div className="relative border-t border-border/70 px-3.5 py-3">
          <ReasoningSlider reasoning={reasoning} />
        </div>
      ) : null}
      <div className="relative border-t border-border/70 p-1.5">
        <button
          type="button"
          onClick={onToggleFavorite}
          aria-pressed={favorite}
          className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-muted/55 text-[13px] text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/45"
        >
          {favorite ? <Star className="size-3.5 fill-current" aria-hidden="true" /> : <Plus className="size-3.5" aria-hidden="true" />}
          {favorite ? "Remove from favorites" : "Add to favorites"}
        </button>
      </div>
    </section>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right text-foreground tabular-nums">{value}</dd>
    </div>
  );
}

function ReasoningSlider({ reasoning }: { reasoning: Reasoning }) {
  const { efforts, value, onValueChange } = reasoning;
  const index = Math.max(0, efforts.findIndex((effort) => effort === value));
  const fill = `${((index + 1) / efforts.length) * 100}%`;

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1 : 0;
    const next = efforts[index + step];
    if (!step || !next) return;
    event.preventDefault();
    onValueChange(next);
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-effort="${next}"]`)?.focus();
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between text-[13px]">
        <span className="text-muted-foreground">Reasoning</span>
        <span className="text-foreground">{value ? formatReasoningEffort(value) : "Default"}</span>
      </div>
      <div
        role="radiogroup"
        aria-label="Reasoning effort"
        onKeyDown={handleKeyDown}
        className="relative flex h-8 overflow-hidden rounded-lg bg-muted/55"
      >
        <span
          aria-hidden="true"
          className="reasoning-fill pointer-events-none absolute inset-y-0 left-0 rounded-lg transition-[width] duration-150 ease-out motion-reduce:transition-none"
          style={{ width: fill }}
        >
          <span className="absolute inset-y-1 right-1 w-2.5 rounded-[5px] bg-white shadow-sm ring-1 ring-black/15" />
        </span>
        {efforts.map((effort, effortIndex) => (
          <button
            key={effort}
            type="button"
            role="radio"
            data-effort={effort}
            aria-checked={effort === value}
            aria-label={formatReasoningEffort(effort)}
            title={formatReasoningEffort(effort)}
            tabIndex={effortIndex === index ? 0 : -1}
            onClick={() => onValueChange(effort)}
            className="relative flex-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45"
          >
            {effortIndex > index ? (
              <span aria-hidden="true" className="absolute top-1/2 right-1/2 h-2.5 w-px -translate-y-1/2 bg-muted-foreground/35" />
            ) : null}
          </button>
        ))}
      </div>
    </div>
  );
}

function ProviderLogo({
  provider,
  className,
}: {
  provider?: AgentProvider;
  className?: string;
}) {
  if (provider === "xai") return <GrokLogo className={className} />;
  if (provider === "anthropic") return <ClaudeLogo className={className} />;
  return <OpenAILogo className={className} />;
}

function formatContextLimit(limit: number) {
  return limit >= 1_000_000
    ? `${Math.round(limit / 100_000) / 10}M`
    : `${Math.round(limit / 1000)}K`;
}
