import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { retireManagedBoat } from "./migrations";

async function runToEnd(seed: Parameters<typeof fakeDb>[0]) {
  const { db, rows } = fakeDb(seed);
  const queue: Array<Record<string, unknown>> = [{}];
  const ctx = { db, scheduler: { runAfter: async (_delay: number, _ref: unknown, args: Record<string, unknown>) => void queue.push(args) } };
  let calls = 0;
  for (let args = queue.shift(); args; args = queue.shift()) {
    await handlerOf(retireManagedBoat)(ctx, args);
    calls += 1;
  }
  return { rows, calls };
}

describe("retireManagedBoat", () => {
  it("clears the Boat account preference on every page and leaves the rest of each account alone", async () => {
    const accounts = Array.from({ length: 150 }, (_, index) => ({
      authorId: `user-${index}`,
      email: `user-${index}@example.com`,
      updatedAt: 1,
      ...(index % 2 === 0 ? { preferServer: true } : {}),
    }));
    const { rows, calls } = await runToEnd({ boatAccounts: accounts });

    expect(calls).toBe(3);
    expect(rows("boatAccounts").filter((account) => account.preferServer !== undefined)).toEqual([]);
    expect(rows("boatAccounts").map((account) => account.email)).toEqual(accounts.map((account) => account.email));
  });

  it("drops the Usage page from saved sidebars and keeps the other pages", async () => {
    const { rows } = await runToEnd({
      userSettings: [
        { authorId: "a", sidebarPages: ["pulls", "usage", "drive"], createdAt: 1, updatedAt: 1 },
        { authorId: "b", sidebarPages: ["usage"], createdAt: 1, updatedAt: 1 },
        { authorId: "c", sidebarPages: ["drive"], createdAt: 1, updatedAt: 1 },
        { authorId: "d", createdAt: 1, updatedAt: 1 },
      ],
    });

    expect(rows("userSettings").map((row) => row.sidebarPages)).toEqual([["pulls", "drive"], [], ["drive"], undefined]);
  });
});
