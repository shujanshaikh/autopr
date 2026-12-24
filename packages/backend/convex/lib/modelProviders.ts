export type ProviderField = { label: string; placeholder: string; pattern: RegExp; optional?: true };

export type ModelProvider = {
  label: string;
  kind: "lab" | "gateway" | "host";
  keyPage?: string;
  keyPrefixes?: readonly string[];
  fields?: Readonly<Record<string, ProviderField>>;
  modelsDev?: { id: string; defaultModel?: string; utilityModel?: string; skip?: RegExp };
  defaultApi?: "chat" | "responses";
};

export const PROVIDER_KINDS = { lab: "Model makers", gateway: "Gateways", host: "Inference hosts" } as const satisfies Record<ModelProvider["kind"], string>;

const PUBLIC_ADDRESS = /^https:\/\/(?![^/]*\.(?:local|localhost|internal|lan|home|corp|arpa)(?:\/|$))(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]*[a-z\d])(?:\/[\w.~-]+)*\/?$/i;

const PROVIDERS = {
  anthropic: {
    label: "Anthropic",
    kind: "lab",
    keyPage: "https://platform.claude.com/settings/keys",
    keyPrefixes: ["sk-ant-"],
  },
  openai: {
    label: "OpenAI",
    kind: "lab",
    keyPage: "https://platform.openai.com/api-keys",
    keyPrefixes: ["sk-"],
  },
  google: {
    label: "Google",
    kind: "lab",
    keyPage: "https://aistudio.google.com/api-keys",
    keyPrefixes: ["AQ.", "AIza"],
  },
  openrouter: {
    label: "OpenRouter",
    kind: "gateway",
    keyPage: "https://openrouter.ai/settings/keys",
    keyPrefixes: ["sk-or-"],
    modelsDev: { id: "openrouter", defaultModel: "anthropic/claude-opus-5.5", utilityModel: "anthropic/claude-haiku-5.5" },
  },
  vercel: {
    label: "Vercel AI Gateway",
    kind: "gateway",
    keyPage: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys",
    modelsDev: { id: "vercel", defaultModel: "anthropic/claude-opus-5.5", utilityModel: "anthropic/claude-haiku-5.5" },
  },
  xai: {
    label: "xAI",
    kind: "lab",
    keyPage: "https://console.x.ai/team/default/api-keys",
    modelsDev: { id: "xai", defaultModel: "grok-4.7" },
  },
  mistral: {
    label: "Mistral",
    kind: "lab",
    keyPage: "https://console.mistral.ai/api-keys",
    modelsDev: { id: "mistral", defaultModel: "mistral-large-4", utilityModel: "mistral-small-latest" },
  },
  deepseek: {
    label: "DeepSeek",
    kind: "lab",
    keyPage: "https://platform.deepseek.com/api_keys",
    modelsDev: { id: "deepseek", defaultModel: "deepseek-v4-pro", utilityModel: "deepseek-flash" },
  },
  moonshotai: {
    label: "Moonshot AI",
    kind: "lab",
    keyPage: "https://platform.kimi.ai/console/api-keys",
    modelsDev: { id: "moonshotai", defaultModel: "kimi-k3.1-pro" },
  },
  zai: {
    label: "Z.ai",
    kind: "lab",
    keyPage: "https://z.ai/manage-apikey/apikey-list",
    modelsDev: { id: "zai", defaultModel: "glm-5.4", utilityModel: "glm-5.3-flash" },
  },
  alibaba: {
    label: "Alibaba Cloud",
    kind: "lab",
    keyPage: "https://modelstudio.console.alibabacloud.com/ap-southeast-1/settings/api-key",
    keyPrefixes: ["sk-"],
    modelsDev: { id: "alibaba", defaultModel: "qwen4-max", utilityModel: "qwen3.8-flash" },
  },
  meta: {
    label: "Meta",
    kind: "lab",
    keyPage: "https://dev.meta.ai",
    keyPrefixes: ["LLM_"],
    modelsDev: { id: "meta", defaultModel: "muse-wonder-1.0", utilityModel: "muse-ember-1.1" },
  },
  groq: {
    label: "Groq",
    kind: "host",
    keyPage: "https://console.groq.com/keys",
    modelsDev: { id: "groq", defaultModel: "openai/gpt-oss-120b", utilityModel: "openai/gpt-oss-20b" },
  },
  cerebras: {
    label: "Cerebras",
    kind: "host",
    keyPage: "https://cloud.cerebras.ai",
    modelsDev: { id: "cerebras", defaultModel: "gpt-oss-120b" },
  },
  togetherai: {
    label: "Together AI",
    kind: "host",
    keyPage: "https://api.together.ai/settings/projects/~current/api-keys",
    modelsDev: { id: "togetherai", defaultModel: "moonshotai/Kimi-K3.1-Pro", utilityModel: "zai-org/GLM-5.3-Flash" },
  },
  minimax: {
    label: "MiniMax",
    kind: "lab",
    keyPage: "https://platform.minimax.io/user-center/basic-information/interface-key",
    modelsDev: { id: "minimax", defaultModel: "MiniMax-M4", utilityModel: "MiniMax-M3.1-Flash" },
  },
  "fireworks-ai": {
    label: "Fireworks AI",
    kind: "host",
    keyPage: "https://app.fireworks.ai/settings/users/api-keys",
    modelsDev: { id: "fireworks-ai", defaultModel: "accounts/fireworks/models/kimi-k3p1-pro", utilityModel: "accounts/fireworks/models/glm-5p3-flash" },
  },
  deepinfra: {
    label: "DeepInfra",
    kind: "host",
    keyPage: "https://deepinfra.com/dash/keys",
    modelsDev: { id: "deepinfra", defaultModel: "moonshotai/Kimi-K3.1-Pro", utilityModel: "zai-org/GLM-5.3-Flash" },
  },
  baseten: {
    label: "Baseten",
    kind: "host",
    keyPage: "https://app.baseten.co/settings/api_keys",
    modelsDev: { id: "baseten", defaultModel: "zai-org/GLM-5.4", utilityModel: "zai-org/GLM-5.3-Flash" },
  },
  nvidia: {
    label: "NVIDIA",
    kind: "host",
    keyPage: "https://build.nvidia.com",
    modelsDev: { id: "nvidia", defaultModel: "moonshotai/kimi-k3.1-pro", utilityModel: "z-ai/glm-5.3-flash" },
  },
  huggingface: {
    label: "Hugging Face",
    kind: "host",
    keyPage: "https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained",
    modelsDev: { id: "huggingface", defaultModel: "moonshotai/Kimi-K3.1-Pro", utilityModel: "zai-org/GLM-5.3-Flash" },
  },
  "ollama-cloud": {
    label: "Ollama Cloud",
    kind: "host",
    keyPage: "https://ollama.com/settings/keys",
    modelsDev: { id: "ollama-cloud", defaultModel: "glm-5.4", utilityModel: "glm-5.3-flash" },
  },
  llmgateway: {
    label: "LLM Gateway",
    kind: "gateway",
    keyPage: "https://llmgateway.io/dashboard",
    modelsDev: { id: "llmgateway", defaultModel: "claude-opus-5-5", utilityModel: "claude-haiku-5-5" },
  },
  opencode: {
    label: "OpenCode Zen",
    kind: "gateway",
    keyPage: "https://opencode.ai/console",
    modelsDev: { id: "opencode", defaultModel: "claude-opus-5-5", utilityModel: "claude-haiku-5-5", skip: /-free$/ },
    defaultApi: "chat",
  },
  "opencode-go": {
    label: "OpenCode Go",
    kind: "gateway",
    keyPage: "https://opencode.ai/console",
    modelsDev: { id: "opencode-go", defaultModel: "glm-5.4", utilityModel: "glm-5.3-flash", skip: /-free$|-contributor/ },
    defaultApi: "chat",
  },
  "kimi-code": {
    label: "Kimi Code",
    kind: "lab",
    keyPage: "https://www.kimi.ai/code/console",
    modelsDev: { id: "kimi-code-plan-global", defaultModel: "k3.1-pro", utilityModel: "kimi-for-coding" },
  },
  "amazon-bedrock": {
    label: "Amazon Bedrock",
    kind: "host",
    keyPage: "https://console.aws.amazon.com/bedrock/home#/api-keys",
    fields: { region: { label: "AWS region", placeholder: "us-east-1", pattern: /^[a-z]{2}(?:-[a-z]+){1,2}-\d$/ } },
    modelsDev: { id: "amazon-bedrock", defaultModel: "global.anthropic.claude-opus-5-5", utilityModel: "global.anthropic.claude-haiku-5-5", skip: /^(?:openai\.gpt-(?!oss-.*:0$|oss-safeguard)|xai\.|google\.gemma-4)/ },
  },
  azure: {
    label: "Microsoft Azure",
    kind: "host",
    keyPage: "https://ai.azure.com",
    fields: { resource: { label: "Resource name", placeholder: "my-resource", pattern: /^[a-z\d](?:[a-z\d-]{0,62}[a-z\d])?$/i } },
    modelsDev: { id: "azure", defaultModel: "gpt-6.2-sol", utilityModel: "gpt-6-luna" },
    defaultApi: "responses",
  },
  "cloudflare-ai-gateway": {
    label: "Cloudflare AI Gateway",
    kind: "gateway",
    keyPage: "https://dash.cloudflare.com/?to=/:account/settings/api-tokens",
    fields: { account: { label: "Account ID", placeholder: "0123456789abcdef0123456789abcdef", pattern: /^[a-f\d]{32}$/i }, gateway: { label: "Gateway name", placeholder: "default", pattern: /^[\w-]{1,64}$/, optional: true } },
    modelsDev: { id: "cloudflare-ai-gateway", defaultModel: "anthropic/claude-opus-5.5", utilityModel: "anthropic/claude-haiku-5.5" },
    defaultApi: "chat",
  },
  "cloudflare-workers-ai": {
    label: "Cloudflare Workers AI",
    kind: "host",
    keyPage: "https://dash.cloudflare.com/?to=/:account/settings/api-tokens",
    fields: { account: { label: "Account ID", placeholder: "0123456789abcdef0123456789abcdef", pattern: /^[a-f\d]{32}$/i }, gateway: { label: "Gateway name", placeholder: "default", pattern: /^[\w-]{1,64}$/, optional: true } },
    modelsDev: { id: "cloudflare-workers-ai", defaultModel: "@cf/zai-org/glm-5.3", utilityModel: "@cf/openai/gpt-oss-20b" },
  },
  neon: {
    label: "Neon AI Gateway",
    kind: "gateway",
    keyPage: "https://console.neon.tech",
    fields: { host: { label: "Base URL", placeholder: "https://your-branch-host", pattern: PUBLIC_ADDRESS } },
    modelsDev: { id: "neon", defaultModel: "claude-opus-5-5", utilityModel: "claude-haiku-5-5" },
    defaultApi: "chat",
  },
  custom: {
    label: "Custom endpoint",
    kind: "gateway",
    fields: { address: { label: "Base URL", placeholder: "https://api.example.com/v1", pattern: PUBLIC_ADDRESS }, models: { label: "Model IDs, separated by commas", placeholder: "my-model, my-other-model", pattern: /^[^\s,]+(?:\s*,\s*[^\s,]+)*$/ } },
  },
} as const satisfies Record<string, ModelProvider>;

export type AgentProvider = keyof typeof PROVIDERS;

export const MODEL_PROVIDERS: Readonly<Record<AgentProvider, ModelProvider>> = PROVIDERS;

export const AGENT_PROVIDERS = Object.keys(PROVIDERS) as AgentProvider[];
