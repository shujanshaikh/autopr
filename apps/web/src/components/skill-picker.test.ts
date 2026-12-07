import { describe, expect, it } from "vite-plus/test";

import { skillTrigger } from "./skill-picker";

describe("skillTrigger", () => {
  it("stays closed inside words, paths, and after the token", () => {
    expect(skillTrigger("US$5", 4)).toBeUndefined();
    expect(skillTrigger("src/lib", 7)).toBeUndefined();
    expect(skillTrigger("$deploy now", 11)).toBeUndefined();
  });
});
