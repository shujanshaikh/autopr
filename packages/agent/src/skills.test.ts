import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { discoverSkills } from "./skills";
import { hostProvider, hostSession } from "./test/host";

const discoverWithout = (command: "head" | "perl") => Effect.gen(function* () {
  const dir = mkdtempSync(join(tmpdir(), "autopr-skills-"));
  const drive = ".autopr/drive/t1";
  const write = (root: string, folder: string, name: string, description: string) => {
    const path = `${root}/skills/${folder}/SKILL.md`;
    mkdirSync(join(dir, root, "skills", folder), { recursive: true });
    writeFileSync(join(dir, path), `---\nname: ${name}\ndescription: ${description}\n---\n`);
    return path;
  };
  try {
    const first = write(".agents", "a 'quoted' folder", "shared", "First");
    write(".agents", "b", "shared", "Second");
    write(".claude", "shared", "shared", "Third");
    const other = write(".claude", "café", "other", "Other");
    write(".claude", "oversize", "oversize", "x".repeat(16 * 1024));
    const pilot = write(`${drive}/pilot`, "example", "ignored", "Pilot");
    write(`${drive}/project`, "example", "ignored", "Project");
    write(`${drive}/personal`, "example", "ignored", "Personal");

    writeFileSync(join(dir, command), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const host = hostProvider();
    const session = yield* Effect.promise(() => hostSession(dir, {
      ...host,
      exec: (id, input) => host.exec(id, { ...input, env: { ...input.env, PATH: `${dir}:${process.env.PATH}`, PERL_UNICODE: "O" } }),
    }));
    expect(yield* discoverSkills(session, drive, true)).toEqual([
      { name: "example", description: "Pilot", path: pilot, source: "drive" },
      { name: "other", description: "Other", path: other, source: "repository" },
      { name: "shared", description: "First", path: first, source: "repository" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.live("batches bounded skill headers without a head process per file and preserves root precedence", () => discoverWithout("head"));

it.live("falls back to the shell reader when Perl cannot run", () => discoverWithout("perl"));
