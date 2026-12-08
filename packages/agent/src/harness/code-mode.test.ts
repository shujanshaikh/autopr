import { describe, expect, it } from "vite-plus/test";

import { checkCode, CodeError, type CodeTool, runCode } from "./code-mode";

const run = (code: string, tools: Record<string, CodeTool> = {}, globals: Record<string, unknown> = {}) =>
  runCode({ code, tools, globals, timeoutMs: 60_000 });

const failure = async (code: string, tools?: Record<string, CodeTool>) => {
  const error = await run(code, tools).catch((caught: unknown) => caught);
  if (!(error instanceof CodeError)) throw new Error(`Expected a failure, got ${JSON.stringify(error)}`);
  return error;
};

describe("runCode", () => {
  it("returns the code's value and log, with the host's globals in scope", async () => {
    expect(await run("console.log('seen', state); return { next: state.count + 1 }", {}, { state: { count: 1 } }))
      .toEqual({ value: { next: 2 }, log: 'seen {"count":1}\n' });
    expect(await run("return")).toEqual({ value: null, log: "" });
  });

  it("runs a few tool calls at a time, and a failed call is an error the code can catch", async () => {
    let open = 0;
    let most = 0;
    const tools: Record<string, CodeTool> = {
      slow: async (input) => {
        most = Math.max(most, open += 1);
        await new Promise((resolve) => setTimeout(resolve, 10));
        open -= 1;
        return input;
      },
      broken: async () => {
        throw new Error("GitHub returned 404");
      },
    };
    expect((await run("return await Promise.all(Array.from({ length: 20 }, (_, n) => tools.slow({ n })))", tools)).value).toHaveLength(20);
    expect(most).toBe(6);
    expect((await run("try { await tools.broken() } catch (error) { return error.message }", tools)).value).toBe("GitHub returned 404");
    expect((await failure("await tools.broken()", tools)).message).toContain("GitHub returned 404");
  });

  it("gives the code nothing of the host", async () => {
    const { value } = await run(`
      const names = ["process", "require", "fetch", "setTimeout", "Buffer", "call"];
      const found = names.filter((name) => { try { return eval(name) !== undefined } catch { return false } });
      const escaped = await tools.ping.constructor("return process.env")().catch((error) => error.message);
      return found.join(",") + escaped;
    `, { ping: async () => null });
    expect(value).toBe("'process' is not defined");
    expect((await failure('await import("node:fs")')).message).toMatch(/Error/);
  });

  it("says what is wrong with code that cannot finish", async () => {
    expect((await failure("const x = ;")).message).toMatch(/SyntaxError/);
    const thrown = await failure('console.log("before");\nthrow new TypeError("no runs")');
    expect(thrown.message).toBe("TypeError: no runs (line 2)");
    expect(thrown.log).toBe("before\n");
    expect((await failure("await new Promise(() => {})")).message).toContain("never happen");
    expect((await failure("return 'x'.repeat(100000)")).message).toContain("Return less");
    expect((await failure("const all = []; while (true) all.push({ a: 1 })")).message).toMatch(/memory|without waiting/);
  }, 20_000);

  it("stops code that never yields, even when it swallows errors", async () => {
    expect((await failure("while (true) { try { while (true) {} } catch {} }")).message).toContain("without waiting for a tool");
    expect((await failure("while (true) await null")).message).toContain("without waiting for a tool");
    const instant: Record<string, CodeTool> = { instant: async () => null };
    expect((await failure("while (true) { try { await tools.instant() } catch {} }", instant)).message).toContain("200 tool calls");
    expect((await failure("while (true) { tools.instant() }", instant)).message).toContain("200 tool calls");
  }, 40_000);

  it("aborts running tools when it is cancelled or out of time", async () => {
    const aborted: boolean[] = [];
    const hang: CodeTool = (_input, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted.push(true);
        reject(new Error("aborted"));
      });
    });
    const controller = new AbortController();
    const cancelled = runCode({ code: "await tools.hang()", tools: { hang }, timeoutMs: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 500);
    await expect(cancelled).rejects.toThrow("cancelled");
    await expect(runCode({ code: "await tools.hang()", tools: { hang }, timeoutMs: 1_000 })).rejects.toThrow("did not finish");
    expect(aborted).toEqual([true, true]);
  });

  it("checks that code parses without running it", async () => {
    await checkCode("await tools.missing(); return 1");
    await checkCode("}); while (true) {} (async () => {");
    await expect(checkCode("return {")).rejects.toThrow("SyntaxError");
  });
});
