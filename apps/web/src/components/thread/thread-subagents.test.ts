import { describe, expect, it } from "vite-plus/test";

import { findSubagent, subagentRefOf, type ThreadSubagent } from "./thread-subagents";

const children = [{ path: "1.1" }, { path: "1.2" }] as ThreadSubagent[];

describe("thread subagents", () => {
  it("finds a subagent by the ref its parent used, relative or full", () => {
    expect(findSubagent(children, "2")).toBe(children[1]);
    expect(findSubagent(children, "Subagent 1.1")).toBe(children[0]);
    expect(findSubagent(children, "3")).toBeUndefined();
    expect(findSubagent(undefined, "1")).toBeUndefined();
  });

  it("reads which subagent a tool call was about", () => {
    expect(subagentRefOf("subagent_start", { subagent: "2", placement: "fresh" }, "Started")).toBe("2");
    expect(subagentRefOf("subagent_draft", { title: "Fix" }, "Drafted Subagent 1.3 \"Fix\".")).toBe("1.3");
    expect(subagentRefOf("subagent_list", {}, "Your subagents (1): Subagent 1")).toBeUndefined();
    expect(subagentRefOf("run", { subagent: "1" }, "")).toBeUndefined();
  });
});
