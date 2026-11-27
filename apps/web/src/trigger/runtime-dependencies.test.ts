import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

function realtimeWriterSource(require: NodeJS.Require) {
  const coreEntry = require.resolve("@trigger.dev/core/v3");
  return readFileSync(path.join(path.dirname(coreEntry), "realtimeStreams", "streamsWriterV2.js"), "utf8");
}

// The patched @trigger.dev/core forces Trigger realtime writers onto the fetch transport.
describe("patched Trigger realtime writers", () => {
  const webRequire = createRequire(path.join(process.cwd(), "package.json"));

  it("use the fetch transport in tasks", () => {
    expect(realtimeWriterSource(webRequire)).toContain('forceTransport: "fetch"');
  });

  it("use the fetch transport in the Trigger CLI", () => {
    const cliRequire = createRequire(webRequire.resolve("trigger.dev/package.json"));
    expect(realtimeWriterSource(cliRequire)).toContain('forceTransport: "fetch"');
  });
});
