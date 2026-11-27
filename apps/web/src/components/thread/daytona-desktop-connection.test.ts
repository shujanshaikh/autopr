import { describe, expect, it, vi } from "vite-plus/test";

import {
  DESKTOP_PREVIEW_HEARTBEAT_MS,
  getDaytonaDesktopSession,
  subscribeDesktopActivity,
} from "./daytona-desktop-connection";

const preview = {
  expiresInSeconds: 3_600,
  port: 6_080,
  url: "https://desktop.test",
  websocketUrl: "wss://desktop.test",
};

describe("Daytona desktop connection", () => {
  it("retries a preview request while Convex rotates its auth token", async () => {
    vi.useFakeTimers();
    const session = getDaytonaDesktopSession("project-auth-rotation");
    const close = session.subscribe(() => undefined);
    const request = vi.fn()
      .mockRejectedValueOnce(new Error('Uncaught ConvexError: {"code":"UNAUTHORIZED"}'))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(preview);

    try {
      const loaded = session.request(request);
      await vi.runAllTimersAsync();
      await expect(loaded).resolves.toBe(true);
      expect(request).toHaveBeenCalledTimes(3);
      expect(session.getSnapshot().connection?.websocketUrl).toBe(preview.websocketUrl);
    } finally {
      close();
      vi.useRealTimers();
    }
  });

  it("does not repeat a permanent Daytona failure", async () => {
    const session = getDaytonaDesktopSession("project-permanent-failure");
    const close = session.subscribe(() => undefined);
    const request = vi.fn().mockRejectedValue(new Error("x11vnc did not become ready"));

    await expect(session.request(request)).resolves.toBe(false);
    expect(request).toHaveBeenCalledOnce();
    expect(session.getSnapshot().error).toBe("x11vnc did not become ready");
    close();
  });

  it("absorbs a second viewer's stale failure after one route recovery", async () => {
    const session = getDaytonaDesktopSession("project-shared");
    const compactRevisions: number[] = [];
    const fullRevisions: number[] = [];
    const closeCompact = session.subscribe(() => {
      const revision = session.getSnapshot().connection?.revision;
      if (revision !== undefined) compactRevisions.push(revision);
    });
    const closeFull = session.subscribe(() => {
      const revision = session.getSnapshot().connection?.revision;
      if (revision !== undefined) fullRevisions.push(revision);
    });

    await session.request(async () => preview);
    const failedRevision = session.getSnapshot().connection?.revision;
    if (failedRevision === undefined) throw new Error("initial desktop route is missing");

    let resolveRecovery: ((value: typeof preview) => void) | undefined;
    const recoveryPreview = new Promise<typeof preview>((resolve) => {
      resolveRecovery = resolve;
    });
    const recover = vi.fn(() => recoveryPreview);
    const compactRecovery = session.request(recover, {
      recoverStream: true,
      preserveConnection: true,
      failedRevision,
    });
    const fullRecovery = session.request(recover, {
      recoverStream: true,
      preserveConnection: true,
      failedRevision,
    });

    resolveRecovery?.({ ...preview, websocketUrl: "wss://desktop-recovered.test" });
    await expect(Promise.all([compactRecovery, fullRecovery])).resolves.toEqual([true, true]);

    expect(recover).toHaveBeenCalledOnce();
    expect(session.getSnapshot().connection).toMatchObject({
      websocketUrl: "wss://desktop-recovered.test",
      revision: failedRevision + 1,
    });
    expect(compactRevisions.at(-1)).toBe(failedRevision + 1);
    expect(fullRevisions.at(-1)).toBe(failedRevision + 1);

    await expect(session.request(recover, {
      recoverStream: true,
      preserveConnection: true,
      failedRevision,
    })).resolves.toBe("current");
    expect(recover).toHaveBeenCalledOnce();

    closeCompact();
    closeFull();
  });

  it("shares one activity heartbeat between desktop viewers", async () => {
    vi.useFakeTimers();
    const compactRefresh = vi.fn(async () => undefined);
    const fullRefresh = vi.fn(async () => undefined);
    const closeCompact = subscribeDesktopActivity("project-active", compactRefresh);
    const closeFull = subscribeDesktopActivity("project-active", fullRefresh);

    try {
      await vi.advanceTimersByTimeAsync(DESKTOP_PREVIEW_HEARTBEAT_MS);
      expect(compactRefresh).toHaveBeenCalledOnce();
      expect(fullRefresh).not.toHaveBeenCalled();

      closeCompact();
      await vi.advanceTimersByTimeAsync(DESKTOP_PREVIEW_HEARTBEAT_MS);
      expect(fullRefresh).toHaveBeenCalledOnce();
    } finally {
      closeCompact();
      closeFull();
      vi.useRealTimers();
    }
  });
});
