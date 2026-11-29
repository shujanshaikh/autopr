import { describe, expect, it } from "vite-plus/test";

import { clampSkillDescription, formatSkillFile, mergeSkills, parseSkillFrontmatter } from "./skills";

describe("parseSkillFrontmatter", () => {
  it("reads name and description", () => {
    expect(parseSkillFrontmatter([
      "---",
      "name: deploy",
      "description: Deploy the application. Use when asked to deploy.",
      "---",
      "1. Run `scripts/deploy.sh`",
    ].join("\n"))).toEqual({ name: "deploy", description: "Deploy the application. Use when asked to deploy." });
  });

  it("reads quoted, folded, and literal values and ignores other keys", () => {
    expect(parseSkillFrontmatter("---\nname: \"gh-stack\"\nlicense: MIT\ndescription: 'It''s stacked'\n---\n")).toEqual({
      name: "gh-stack",
      description: "It's stacked",
    });
    expect(parseSkillFrontmatter("---\nname: notes\ndescription: >-\n  Use when asked\n  to take notes.\nmetadata:\n  owner: me\n---\n").description)
      .toBe("Use when asked to take notes.");
    expect(parseSkillFrontmatter("---\ndescription: |\n  line one\n  line two\n---").description).toBe("line one\nline two");
    expect(parseSkillFrontmatter("---\ndescription: plain\n  continued # comment\n---").description).toBe("plain continued");
  });

  it("returns nothing without frontmatter or with empty values", () => {
    expect(parseSkillFrontmatter("# Deploy\nname: deploy")).toEqual({});
    expect(parseSkillFrontmatter("---\nname:\ndescription: \"\"\n---\n")).toEqual({});
  });
});

describe("mergeSkills", () => {
  it("keeps the first source for each name", () => {
    const repo = { name: "deploy", description: "repo", path: ".agents/skills/deploy/SKILL.md", source: "repository" as const };
    const drive = { name: "deploy", description: "drive", path: "skills/deploy/SKILL.md", source: "drive" as const };
    const other = { name: "audit", path: "skills/audit/SKILL.md", source: "drive" as const };
    expect(mergeSkills([repo], [drive, other])).toEqual([other, repo]);
  });
});

describe("skill files", () => {
  it("round-trips a generated SKILL.md", () => {
    const content = formatSkillFile({ name: "deploy", description: 'Use when "shipping"\nto prod', instructions: "1. Ship it" });
    expect(parseSkillFrontmatter(content)).toEqual({ name: "deploy", description: 'Use when "shipping" to prod' });
    expect(content.endsWith("1. Ship it\n")).toBe(true);
  });

  it("clamps long descriptions", () => {
    expect(clampSkillDescription("x".repeat(2_000))?.length).toBe(1_024);
    expect(clampSkillDescription("  ")).toBeUndefined();
  });
});
