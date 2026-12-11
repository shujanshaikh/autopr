import { describe, expect, it } from "vite-plus/test";

import { dockSandboxId, formatPairingCode, isDockSandbox, normalizePairingCode, parseDockSandboxId, repositoryFullName, splitChunks } from "./dock";

describe("dock", () => {
  it("reads a pairing code however it is typed, and refuses letters that look alike", () => {
    for (const typed of ["8SRAG9ZK", "8sra-g9zk", " 8sra g9zk "]) expect(normalizePairingCode(typed)).toBe("8SRAG9ZK");
    for (const typed of ["8SRA-G9Z", "8SRA-G9ZKK", "8SRA-G9Z0", "8SRA-G9ZI"]) expect(normalizePairingCode(typed)).toBeUndefined();
    expect(formatPairingCode("8SRAG9ZK")).toBe("8SRA-G9ZK");
  });

  it("tells a device thread from a cloud sandbox", () => {
    const id = dockSandboxId("device-1", "thread-1");
    expect(isDockSandbox(id)).toBe(true);
    expect(parseDockSandboxId(id)).toEqual({ deviceId: "device-1", threadId: "thread-1" });
    for (const other of [undefined, "bx_123", "dock:", "dock:a", "dock:a:b:c"]) expect(parseDockSandboxId(other)).toBeUndefined();
  });

  it("matches a clone to its project from any GitHub remote", () => {
    for (const remote of [
      "https://github.com/Acme/Widget.git",
      "https://github.com/acme/widget/",
      "https://token@github.com/acme/widget",
      "git@github.com:acme/widget.git",
      "ssh://git@github.com:22/acme/widget.git",
      "ssh://git@ssh.github.com:443/acme/widget.git",
      "git@ssh.github.com:acme/widget.git",
    ]) expect(repositoryFullName(remote)).toBe("acme/widget");
    for (const remote of ["https://gitlab.com/acme/widget.git", "https://github.com.evil.example/acme/widget", "/srv/acme/widget.git"]) {
      expect(repositoryFullName(remote)).toBeUndefined();
    }
  });

  it("splits bytes without losing the tail", () => {
    expect(splitChunks(Uint8Array.of(1, 2, 3, 4, 5), 2).map((chunk) => [...chunk])).toEqual([[1, 2], [3, 4], [5]]);
    expect(splitChunks(new Uint8Array())).toEqual([]);
  });
});
