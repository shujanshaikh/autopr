import { expect, it } from "vite-plus/test";

import { pullRequestFileKind } from "./pull-request-file-kind";

it.each([
  ["pnpm-lock.yaml", "generated"],
  ["packages/backend/convex/_generated/api.d.ts", "generated"],
  ["apps/web/src/routeTree.gen.ts", "generated"],
  ["src/__snapshots__/card.test.ts.snap", "generated"],
  ["apps/web/src/lib/palette.test.ts", "tests"],
  ["convex/lib/fakeDb.test-helper.ts", "tests"],
  ["pkg/server_test.go", "tests"],
  ["tests/conftest.py", "tests"],
  ["db/migrations/0004_users.sql", "database"],
  ["prisma/schema.prisma", "database"],
  ["src/latest.ts", undefined],
  ["src/contest/index.ts", undefined],
  ["docs/specification.md", undefined],
])("sorts %s as %s", (path, kind) => {
  expect(pullRequestFileKind(path)).toBe(kind);
});
