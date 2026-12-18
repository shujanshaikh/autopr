export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/codex/settings/usage";
export const CHATGPT_LIMIT_MESSAGE = "ChatGPT usage limit reached. Review your limits, then resume in Settings → Models.";

export type DeviceChallenge = {
  id: string;
  userCode: string;
  verificationUrl: string;
  interval: number;
};

export type PlanWindow = {
  label: "5h" | "7d";
  remaining: number;
  resetAt: number | null;
};
