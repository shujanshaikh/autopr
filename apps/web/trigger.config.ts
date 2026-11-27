import "dotenv/config";
import { defineConfig } from "@trigger.dev/sdk";

export default defineConfig({
  project: process.env.TRIGGER_PROJECT_REF ?? "proj_utowwgzauraxgrxhwxie",
  runtime: "node-22",
  dirs: ["./src/trigger"],
  machine: "small-1x",
  maxDuration: 3_600,
  build: {
    external: ["@daytona/sdk", "busboy", "e2b", "form-data", "sharp"],
  },
  retries: {
    enabledInDev: false,
    default: {
      maxAttempts: 1,
      minTimeoutInMs: 1_000,
      maxTimeoutInMs: 10_000,
      factor: 2,
      randomize: true,
    },
  },
});
