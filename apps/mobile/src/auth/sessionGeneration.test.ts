import { describe, expect, it, vi } from "vite-plus/test";

import type { MobileSession } from "../types";
import { createSessionPersister } from "./sessionGeneration";

const refreshedSession: MobileSession = {
  accessToken: "new-access-token",
  refreshToken: "new-refresh-token",
  user: {
    id: "user-1",
    email: "user@example.com",
    firstName: null,
    lastName: null,
    profilePictureUrl: null,
  },
};

const signedInSession: MobileSession = {
  accessToken: "signed-in-access-token",
  refreshToken: "signed-in-refresh-token",
  user: {
    id: "user-2",
    email: "other@example.com",
    firstName: null,
    lastName: null,
    profilePictureUrl: null,
  },
};

describe("createSessionPersister", () => {
  it("drops a stale-generation write queued behind a blocked write", async () => {
    let generation = 0;
    const persisted: Array<MobileSession | null> = [];
    let openGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const persist = vi.fn()
      .mockImplementationOnce(async (session: MobileSession | null) => {
        await gate;
        persisted.push(session);
      })
      .mockImplementation(async (session: MobileSession | null) => {
        persisted.push(session);
      });
    const persistSession = createSessionPersister({
      currentGeneration: () => generation,
      persist,
    });

    // A stale refresh starts persisting and blocks inside the store write.
    const refreshWrite = persistSession(refreshedSession, 0);
    await Promise.resolve();
    // Sign-out, then a fresh sign-in, queue their writes behind it.
    generation = 1;
    const signOutWrite = persistSession(null, 1);
    generation = 2;
    const signInWrite = persistSession(signedInSession, 2);
    openGate?.();

    await Promise.all([refreshWrite, signOutWrite, signInWrite]);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persisted).toEqual([refreshedSession, signedInSession]);
  });

  it("keeps accepting writes after a persist failure", async () => {
    const persist = vi.fn()
      .mockRejectedValueOnce(new Error("SecureStore unavailable"))
      .mockResolvedValue(undefined);
    const persistSession = createSessionPersister({
      currentGeneration: () => 0,
      persist,
    });

    await expect(persistSession(refreshedSession, 0))
      .rejects.toThrow("SecureStore unavailable");
    await expect(persistSession(signedInSession, 0)).resolves.toBeUndefined();
    expect(persist).toHaveBeenCalledTimes(2);
  });
});
