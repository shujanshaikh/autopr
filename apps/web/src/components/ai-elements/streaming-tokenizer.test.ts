import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import githubDark from "shiki/themes/github-dark.mjs";
import githubLight from "shiki/themes/github-light.mjs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { forgetTokenizedBlocks, tokenizeStreamedCode } from "./streaming-tokenizer";

const THEMES = { dark: "github-dark", light: "github-light" };

const SAMPLES: Record<string, string> = {
  css: "/* two\n   lines */\n.card {\n  color: #fff;\n\n  &:hover { background: url(\"a.png\"); }\n}\n@media (width > 40rem) {\n  .card { gap: 1rem }\n}",
  go: "package main\n\nconst text = `raw\nstring ${x}`\n\n/* block\ncomment */\nfunc main() {\n\tfmt.Println(text, 'x')\n}\n",
  html: "<!doctype html>\n<style>\n  p { color: red }\n</style>\n<script>\n  const a = `one\n  ${two}`;\n</script>\n<!-- note\nmore -->\n<p class=\"a\">Hi &amp; bye</p>",
  json: "{\n  \"name\": \"autopr\",\n  \"list\": [1, true, null],\n  \"text\": \"a \\\"quote\\\"\"\n}\n",
  markdown: "# Title\n\n- item **bold\n  still** _it_\n\n```ts\nconst a: string = `x\n${1}`;\n```\n\n> quote\n\n| a | b |\n| - | - |\n",
  php: "<h1>Hi</h1>\n<?php\n$a = <<<TEXT\nhello $name\nTEXT;\n/* note\n*/\nfunction f(int $b) { return $b; }\n?>\n<p>done</p>",
  python: "import os\n\ndef f(a):\n    '''doc\n    more'''\n    return f\"{a!r}\" + r'\\d'\n\n@wraps(f)\nclass A(B):\n    x: int = 0x1F\n",
  ruby: "text = <<~SQL\n  select *\n  from #{table}\nSQL\n=begin\nnote\n=end\ndef go = puts(:a, \"b\")\n",
  rust: "/* outer /* inner\n*/ still */\nfn main() {\n    let s = r#\"raw\n\"#;\n    println!(\"{s}\");\n}\n",
  shellscript: "#!/bin/bash\ncat <<EOF\nhello $USER\n$(date)\nEOF\nif [ -f \"$1\" ]; then\n  echo 'two\nlines'\nfi",
  sql: "/* a\nb */\nselect id, 'it''s\nfine' from users where n > 10 -- end\norder by id;",
  tsx: "type A<T> = { a: T };\n\nexport function View({ a }: A<string>) {\n  /* note\n     more */\n  return (\n    <div className=\"x\">\n      {a ? `t ${\n        a\n      }` : <b>no</b>}\n    </div>\n  );\n}\n",
  typescript: "/** Doc\n * @param a\n */\nexport const f = (a: number) => {\n  const t = `one ${a\n    + 1} two`;\n  return /re[/]x/g.test(t);\n};\n",
  vue: "<script setup lang=\"ts\">\nconst a = ref<string>(`x\ny`);\n</script>\n\n<template>\n  <p v-if=\"a > 1\" :class=\"{ b: a }\">{{ a }}</p>\n</template>\n\n<style scoped>\np { color: red }\n</style>",
  yaml: "a: |\n  block\n  text\nb: [1, two, \"three\"]\n# note\nc:\n  - &x y\n  - *x\n",
};

let highlighter: HighlighterCore;

const highlightAll = (code: string, lang: string) => highlighter.codeToTokens(code, { lang, themes: THEMES });
const highlightStreamed = (code: string, lang: string) => tokenizeStreamedCode(highlighter, code, lang);

function expectSameAsFullHighlight(code: string, lang: string) {
  const { grammarState: _streamedState, ...streamed } = highlightStreamed(code, lang);
  const { grammarState: _fullState, ...full } = highlightAll(code, lang);
  expect(streamed).toEqual(full);
}

function countCharactersRead(run: () => void) {
  const codeToTokens = vi.spyOn(highlighter, "codeToTokens");
  run();
  const characters = codeToTokens.mock.calls.reduce((total, [code]) => total + code.length, 0);
  codeToTokens.mockRestore();
  return characters;
}

const lines = (count: number, name = "value") =>
  Array.from({ length: count }, (_, index) => `const ${name}${index} = load(${index});\n`).join("");

beforeAll(async () => {
  const { bundledLanguages } = await import("shiki/langs");
  highlighter = await createHighlighterCore({
    engine: createJavaScriptRegexEngine({ forgiving: true }),
    langs: Object.keys(SAMPLES).map((lang) => bundledLanguages[lang as keyof typeof bundledLanguages]),
    themes: [githubLight, githubDark],
  });
}, 60_000);

beforeEach(forgetTokenizedBlocks);

describe("tokenizeStreamedCode", () => {
  it.each(Object.entries(SAMPLES))("matches a full highlight at every step of streamed %s", (lang, sample) => {
    for (let end = 0; end <= sample.length; end += 1) {
      expectSameAsFullHighlight(sample.slice(0, end), lang);
    }
  });

  it("matches a full highlight at every step of code with Windows line endings", () => {
    const sample = SAMPLES.typescript!.replaceAll("\n", "\r\n");
    for (let end = 0; end <= sample.length; end += 1) {
      expectSameAsFullHighlight(sample.slice(0, end), "typescript");
    }
  });

  it("matches a full highlight for plain text", () => {
    for (const code of ["", "a", "a\n", "a\n\nb", "a\n\nb\nc"]) {
      expectSameAsFullHighlight(code, "text");
    }
  });

  it("matches a full highlight after the text was rewritten, shortened or changed language", () => {
    const code = "/* open\nstill open\nclosed */\nconst a = 1;\nconst b = 2;\n";
    for (const next of [
      code,
      code.replace("/* open", "// open"),
      code.slice(0, 20),
      code.slice(3),
      code,
      `${code}${code}`,
    ]) {
      expectSameAsFullHighlight(next, "typescript");
      expectSameAsFullHighlight(next, "css");
    }
  });

  it("reads each finished line a fixed number of times while a block grows", () => {
    const code = lines(200);
    const read = countCharactersRead(() => {
      for (let end = 0; end <= code.length; end += 10) highlightStreamed(code.slice(0, end), "typescript");
    });

    expect(read).toBeLessThan(code.length * 10);
  });

  it("does not start over when a closing fence arrives in pieces", () => {
    const code = lines(200).trimEnd();
    highlightStreamed(`${code}\n\`\``, "typescript");

    expect(countCharactersRead(() => highlightStreamed(code, "typescript"))).toBeLessThan(100);
  });

  it("keeps blocks apart that stream at the same time and start with the same lines", () => {
    const first = lines(100) + lines(100, "first");
    const second = lines(100) + lines(100, "second");
    const read = countCharactersRead(() => {
      for (let end = 0; end <= second.length; end += 10) {
        highlightStreamed(first.slice(0, end), "typescript");
        highlightStreamed(second.slice(0, end), "typescript");
      }
    });

    expect(read).toBeLessThan((first.length + second.length) * 10);
    expectSameAsFullHighlight(first, "typescript");
    expectSameAsFullHighlight(second, "typescript");
  });

  it("continues from the block that shares the most lines", () => {
    for (const code of [lines(200), lines(3), lines(200)]) highlightStreamed(code, "typescript");

    expect(countCharactersRead(() => highlightStreamed(`${lines(200)}const`, "typescript"))).toBeLessThan(100);
  });

  it("keeps the tokens of finished lines and of unchanged blocks", () => {
    const before = highlightStreamed("const a = 1;\nconst b = 2;\nconst c", "typescript");
    const after = highlightStreamed("const a = 1;\nconst b = 2;\nconst c = 3;", "typescript");

    expect(after.tokens[0]).toBe(before.tokens[0]);
    expect(highlightStreamed("const a = 1;\nconst b = 2;\nconst c = 3;", "typescript")).toBe(after);
  });

  it("forgets the blocks used longest ago", () => {
    const block = (name: number) => `${name}${"x".repeat(100_000)}`;
    const first = highlightStreamed(block(1), "text");
    const second = highlightStreamed(block(2), "text");
    for (const name of [3, 4]) highlightStreamed(block(name), "text");
    expect(highlightStreamed(block(1), "text")).toBe(first);
    highlightStreamed(block(5), "text");

    expect(highlightStreamed(block(1), "text")).toBe(first);
    expect(highlightStreamed(block(2), "text")).not.toBe(second);
  });

  it("remembers a block larger than the limit while it grows", () => {
    const code = "x".repeat(99).concat("\n").repeat(6_000);
    highlightStreamed(code, "text");

    expect(countCharactersRead(() => highlightStreamed(`${code}y`, "text"))).toBeLessThan(1_000);
  });
});
