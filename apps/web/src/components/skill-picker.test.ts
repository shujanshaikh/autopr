import { describe, expect, it } from "vite-plus/test";

import { insertSkillMention, matchSkills, skillTrigger } from "./skill-picker";

const skill = (name: string) => ({ name, path: `skills/${name}/SKILL.md`, source: "drive" as const });

describe("skillTrigger", () => {
  it("opens on $, /, and @ at the start of a word", () => {
    expect(skillTrigger("$dep", 4)).toEqual({ trigger: "$", query: "dep", start: 0 });
    expect(skillTrigger("please /de", 10)).toEqual({ trigger: "/", query: "de", start: 7 });
    expect(skillTrigger("use @", 5)).toEqual({ trigger: "@", query: "", start: 4 });
  });

  it("stays closed inside words, paths, and after the token", () => {
    expect(skillTrigger("US$5", 4)).toBeUndefined();
    expect(skillTrigger("src/lib", 7)).toBeUndefined();
    expect(skillTrigger("$deploy now", 11)).toBeUndefined();
  });
});

describe("insertSkillMention", () => {
  it("replaces the trigger with $name and a space", () => {
    expect(insertSkillMention("run /dep", { trigger: "/", query: "dep", start: 4 }, "deploy")).toEqual({ value: "run $deploy ", caret: 12 });
    expect(insertSkillMention("$d then", { trigger: "$", query: "d", start: 0 }, "deploy")).toEqual({ value: "$deploy then", caret: 8 });
  });
});

describe("matchSkills", () => {
  it("ranks prefix matches first", () => {
    expect(matchSkills([skill("audit-deploy"), skill("deploy"), skill("lint")], "dep").map(({ name }) => name))
      .toEqual(["deploy", "audit-deploy"]);
  });
});
