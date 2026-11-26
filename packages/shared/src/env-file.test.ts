import { describe, expect, it } from "vite-plus/test";

import { hasEnvAssignmentLine, parseEnvFile, validateEnvImport } from "./env-file";

describe("parseEnvFile", () => {
  it("parses exports, quoted values, escapes, and comments", () => {
    expect(parseEnvFile([
      "export API_URL=https://example.test # production",
      "TOKEN='literal value'",
      'MULTILINE="first\\nsecond"',
    ].join("\n"))).toEqual({
      entries: [
        { envName: "API_URL", value: "https://example.test" },
        { envName: "TOKEN", value: "literal value" },
        { envName: "MULTILINE", value: "first\nsecond" },
      ],
      errors: [],
      duplicateNames: [],
    });
  });

  it("reports invalid, empty, duplicate, and unterminated assignments", () => {
    const result = parseEnvFile([
      "VALID=one",
      "VALID=two",
      "EMPTY=",
      "not an assignment",
      'BROKEN="value',
    ].join("\n"));

    expect(result.entries).toEqual([{ envName: "VALID", value: "two" }]);
    expect(result.duplicateNames).toEqual(["VALID"]);
    expect(result.errors).toHaveLength(3);
  });

  it("detects pasted text that holds at least one assignment", () => {
    expect(hasEnvAssignmentLine("# comment\r\nexport TOKEN=abc")).toBe(true);
    expect(hasEnvAssignmentLine("just a value")).toBe(false);
  });
});

describe("validateEnvImport", () => {
  it("refuses text with no assignments or more variables than the limit", () => {
    expect(validateEnvImport("# only a comment", 10)).toHaveProperty("error");
    expect(validateEnvImport("A=1\nB=2\nC=3", 2)).toEqual({ error: "Import at most 2 variables at a time." });
  });

  it("notes when a duplicate name collapsed to its last value", () => {
    expect(validateEnvImport("A=1\nA=2", 10)).toEqual({
      entries: [{ envName: "A", value: "2" }],
      duplicateNote: "; the last duplicate value was kept",
    });
  });
});
