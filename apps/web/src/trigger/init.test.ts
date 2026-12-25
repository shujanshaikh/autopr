import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { expect, it } from "vite-plus/test";

const initFile = pathToFileURL("src/trigger/init.ts").href;

function startWorker(script: string) {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { registerHooks } from "node:module";
      let formatted = 0;
      const format = (error) => {
        formatted += 1;
        return "formatted " + error;
      };
      Error.prepareStackTrace = format;
      ${script}`,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

it("loads Effect and releases streams without formatting a stack, and formats the errors after it", () => {
  const worker = startWorker(`
    await import(${JSON.stringify(initFile)});
    const Effect = await import(${JSON.stringify(import.meta.resolve("effect/Effect"))});
    const stream = new TransformStream();
    stream.readable.getReader().releaseLock();
    stream.writable.getWriter().releaseLock();
    const formattedAtStart = formatted;
    let stack;
    try {
      Effect.runSync(Effect.sync(() => { throw new Error("boom"); }));
    } catch (error) {
      stack = error.stack;
    }
    console.log(JSON.stringify({ formattedAtStart, restored: Error.prepareStackTrace === format, stack }));
  `);

  expect(worker).toEqual({
    formattedAtStart: 0,
    restored: true,
    stack: expect.stringContaining("formatted Error: boom"),
  });
}, 30_000);

it("restores the formatter when Effect fails to load", () => {
  const worker = startWorker(`
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "effect/Effect") throw new Error("not found");
        return nextResolve(specifier, context);
      },
    });
    const failure = await import(${JSON.stringify(initFile)}).then(() => null, (error) => error.message);
    console.log(JSON.stringify({ failure, restored: Error.prepareStackTrace === format }));
  `);

  expect(worker).toEqual({ failure: "not found", restored: true });
}, 30_000);
