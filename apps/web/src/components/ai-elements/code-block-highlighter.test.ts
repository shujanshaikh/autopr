import { createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import githubDark from "shiki/themes/github-dark.mjs";
import githubLight from "shiki/themes/github-light.mjs";
import { expect, it } from "vite-plus/test";

import { tokenizeCode } from "./code-block-highlighter";

it("starts a block over when a newly loaded language changes how it is highlighted", async () => {
  const start = "Text\n\n```ts\n/* open\nstill open\n";
  const whole = `${start}closed */ const a = 1;\n\`\`\`\n\n**bold**\n`;
  await tokenizeCode(start, "markdown");
  await tokenizeCode("const a = 1;", "typescript");
  const { tokens } = await tokenizeCode(whole, "markdown");

  const fresh = await createHighlighterCore({
    engine: createJavaScriptRegexEngine({ forgiving: true }),
    langs: [import("shiki/langs/markdown.mjs"), import("shiki/langs/typescript.mjs")],
    themes: [githubLight, githubDark],
  });
  expect(tokens).toEqual(
    fresh.codeToTokens(whole, { lang: "markdown", themes: { dark: "github-dark", light: "github-light" } }).tokens
  );
}, 30_000);
