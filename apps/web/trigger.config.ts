import "dotenv/config";
import { defineConfig } from "@trigger.dev/sdk";

const project = process.env.TRIGGER_PROJECT_REF?.trim();
if (!project) throw new Error("Set TRIGGER_PROJECT_REF to your Trigger.dev project reference.");

export default defineConfig({
  project,
  runtime: "node-22",
  dirs: ["./src/trigger"],
  machine: "small-1x",
  maxDuration: 3_600,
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
