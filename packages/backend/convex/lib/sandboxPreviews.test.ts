import { describe, expect, it } from "@effect/vitest";

import { terminalCommand } from "./sandboxPreviews";

describe("terminal previews", () => {
  it("starts one loopback ttyd with a clean environment and a fresh hosted-port token", () => {
    expect(terminalCommand).toContain("--port 7681 --interface lo --writable --url-arg");
    expect(terminalCommand).toContain(`cd -- "$1" 2>/dev/null || cd ~;`);
    expect(terminalCommand).toContain(". /home/user/.autopr/env");
    expect(terminalCommand).toContain("sha256sum -c -");
    expect(terminalCommand).toContain("setsid env -i HOME=/home/user ");
    expect(terminalCommand).toContain("--exit-no-conn");
    expect(terminalCommand).toContain("ss -Htn state established '( sport = :7681 )'");
    expect(terminalCommand.indexOf("if ! host hide 7681")).toBeLessThan(terminalCommand.indexOf("setsid env -i"));
    expect(terminalCommand).not.toContain("$HOME");
    expect(terminalCommand.indexOf("unset")).toBeLessThan(terminalCommand.indexOf("set -eu"));
    expect(terminalCommand.indexOf("flock 9")).toBeLessThan(terminalCommand.indexOf("host hide 7681"));
    expect(terminalCommand).toContain("2>&1 9>&- &");
  });
});
