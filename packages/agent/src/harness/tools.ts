import { sandboxTools, type SandboxToolsOptions } from "@opencoredev/sandbox-sdk/ai";
import type { ToolSet } from "ai";

import type { SandboxSession } from "../sandbox/handle";
import { RUN_TIMEOUT_MINUTES } from "./system-prompt";

const OUTPUT_BYTES = 50 * 1_024;

const LIMITS: SandboxToolsOptions["limits"] = {
  run: { timeoutMs: RUN_TIMEOUT_MINUTES * 60_000, maxOutputBytes: OUTPUT_BYTES },
  read_file: { maxOutputBytes: OUTPUT_BYTES },
  process_logs: { maxOutputBytes: OUTPUT_BYTES },
};

const READ_ONLY_TOOLS = ["run", "read_file", "start_process", "process_logs", "stop_process"] as const;

export function machineTools(session: SandboxSession, access: "read" | "write" = "write"): ToolSet {
  return sandboxTools(session.sdk, {
    root: session.workDir,
    limits: LIMITS,
    ...(access === "read" ? { allow: READ_ONLY_TOOLS } : {}),
  });
}
