import { beforeEach, expect, it, vi } from "vite-plus/test";

import { triggerAutopilotAfterRun } from "./autopilot-trigger";

const jobs = vi.hoisted(() => new Map<string, { automatic: boolean }>());

vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: async (parts: string[]) => parts.join(":") },
  tasks: {
    trigger: async (_id: string, payload: { automatic: boolean }, options: { idempotencyKey: string }) => {
      if (!jobs.has(options.idempotencyKey)) jobs.set(options.idempotencyKey, payload);
      return { id: options.idempotencyKey };
    },
  },
}));

const finished = {
  threadId: "thread-1",
  authorId: "owner",
  pullRequestKey: "acme/app#1",
  runId: "run-1",
  assistantMessageId: "message-1",
};

beforeEach(() => jobs.clear());

it("starts the job that publishes a turn when an open page reported the same run first", async () => {
  await triggerAutopilotAfterRun({ ...finished, automatic: false });
  await triggerAutopilotAfterRun({ ...finished, automatic: true });

  expect([...jobs.values()].map((job) => job.automatic)).toEqual([false, true]);
});

it("starts one job when the same report is sent again", async () => {
  await triggerAutopilotAfterRun({ ...finished, automatic: true });
  await triggerAutopilotAfterRun({ ...finished, automatic: true });

  expect(jobs.size).toBe(1);
});
