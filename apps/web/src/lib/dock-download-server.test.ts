import { createHash } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@workos/authkit-tanstack-react-start", () => ({ getAuth: async () => ({ user: null }) }));

import { Route } from "#/routes/dock/$file";

beforeAll(() => vi.stubEnv("VITE_CONVEX_URL", "https://example.convex.cloud"));
afterAll(() => vi.unstubAllEnvs());

async function download(file: string, search = "") {
  const handlers = Route.options.server?.handlers;
  if (!handlers || typeof handlers === "function") throw new Error("Expected a GET handler.");
  return await handlers.GET?.({
    request: new Request(`https://autopr.test/dock/${file}${search}`),
    params: { file },
  } as never) as unknown as Response;
}

describe("dock downloads", () => {
  it("serves installers that carry this site and the checksum of the program they download", async () => {
    const program = await (await download("autopr-dock")).text();
    const sha256 = createHash("sha256").update(program).digest("hex");
    for (const file of ["install.sh", "install.ps1"]) {
      const installer = await (await download(file)).text();
      expect(installer).toContain(sha256);
      expect(installer).toContain("https://autopr.test");
      expect(installer).toContain("https://example.convex.cloud");
      expect(installer).not.toMatch(/@[A-Z0-9_]+@/);
    }
    for (const [platform, node] of [["linux-x64", "node"], ["win32-arm64", "node.exe"]] as const) {
      const release = await (await download("release.json", `?platform=${platform}`)).json();
      expect(program).toContain(release.version);
      expect(release.files).toEqual({ [node]: expect.stringMatching(/^[0-9a-f]{64}$/), "autopr-dock.mjs": sha256 });
    }
  });

  it("answers 404 for anything else", async () => {
    expect(await download("secrets.env")).toMatchObject({ status: 404 });
    expect(await download("release.json", "?platform=plan9-mips")).toMatchObject({ status: 404 });
    expect(await download("release.json", "?platform=constructor")).toMatchObject({ status: 404 });
  });
});
