import { expect, it, vi } from "vite-plus/test";

const loaded = vi.hoisted(() => new Set<string>());

vi.mock("@convex-dev/r2", async (importOriginal) => {
  loaded.add("@convex-dev/r2");
  return importOriginal();
});
vi.mock("@aws-sdk/client-s3", async (importOriginal) => {
  loaded.add("@aws-sdk/client-s3");
  return importOriginal();
});
vi.mock("@aws-sdk/s3-request-presigner", async (importOriginal) => {
  loaded.add("@aws-sdk/s3-request-presigner");
  return importOriginal();
});

it("loads the S3 client for screenshot uploads only, not for the other machine actions", async () => {
  await import("../projectActions");
  await import("../threadMachineActions");
  expect([...loaded]).toEqual([]);

  await import("../recordingArtifactActions");
  expect([...loaded].sort()).toEqual(["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner", "@convex-dev/r2"]);
});
