import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_CODEX_MODEL,
  getCodexContextLimit,
  isCodexReasoningEffortForModel,
  normalizeCodexModelList,
  REASONING_EFFORTS,
  selectCodexModel,
} from "./codexModels";
import { getProjectReasoningEfforts } from "./projectSettings";

describe("Codex model selection", () => {
  it("keeps a requested model the account offers, or any request while the account list is unknown", () => {
    expect(selectCodexModel(["gpt-a", DEFAULT_CODEX_MODEL], " gpt-a ")).toBe("gpt-a");
    expect(selectCodexModel(undefined, "gpt-deep-link")).toBe("gpt-deep-link");
  });

  it("falls back to the default model, then to the account's first model", () => {
    expect(selectCodexModel(["gpt-a", DEFAULT_CODEX_MODEL], "gpt-missing")).toBe(DEFAULT_CODEX_MODEL);
    expect(selectCodexModel(["gpt-a", "gpt-b"], "gpt-missing")).toBe("gpt-a");
    expect(selectCodexModel([])).toBeUndefined();
  });

  it("never offers hidden or blank account models", () => {
    expect(normalizeCodexModelList([" gpt-a ", "", "codex-auto-review", "gpt-b", "gpt-a"])).toEqual(["gpt-a", "gpt-b"]);
    expect(selectCodexModel(["codex-auto-review"])).toBeUndefined();
  });
});

describe("Codex model capabilities", () => {
  it("gives models outside the catalog the standard efforts and a conservative context", () => {
    const unknown = { provider: "openai-codex" as const, modelId: "gpt-account-only" };
    expect(getProjectReasoningEfforts(unknown)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(getCodexContextLimit(unknown.modelId)).toBe(128_000);
  });

  it("validates server-side efforts against the same table the pickers offer", () => {
    for (const modelId of [DEFAULT_CODEX_MODEL, "gpt-6-luna", "gpt-5.5", "gpt-account-only"]) {
      const offered = getProjectReasoningEfforts({ provider: "openai-codex", modelId });
      for (const effort of REASONING_EFFORTS) {
        expect(isCodexReasoningEffortForModel(modelId, effort)).toBe(offered.includes(effort));
      }
    }
  });

  it("matches Codex model ids case-insensitively on the server", () => {
    expect(getProjectReasoningEfforts({ provider: "openai-codex", modelId: "GPT-6-LUNA" }))
      .toEqual(getProjectReasoningEfforts({ provider: "openai-codex", modelId: "gpt-6-luna" }));
  });
});
