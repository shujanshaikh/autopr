import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { setPreferences } from "../userSettings";
import { currentUserId } from "./functions";
import { actionContext, fakeActionCtx } from "./effect.test-helper";
import { fakeDb, handlerOf } from "./fakeDb.test-helper";

describe("a signed-out caller", () => {
  it("is refused by requireUserId and writes nothing", async () => {
    const { db, rows } = fakeDb();
    const signedOut = { db, auth: { getUserIdentity: async () => null } };
    await expect(handlerOf(setPreferences)(signedOut, {})).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    expect(rows("userSettings")).toEqual([]);
  });

  it("is refused by currentUserId", async () => {
    const run = currentUserId.pipe(Effect.provide(actionContext(fakeActionCtx(undefined, null))), Effect.flip);
    expect(await Effect.runPromise(run)).toMatchObject({ code: "UNAUTHORIZED" });
  });
});
