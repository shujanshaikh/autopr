import { AgentLayer } from "@autopr/agent";
import { logger } from "@trigger.dev/sdk";
import { Layer, Logger, ManagedRuntime } from "effect";

import { DockSocketLayer } from "#/lib/dock-relay-server";
import { appMemoMap, ServiceClientsLayer } from "#/lib/runtime-layers";
import { AgentConvex } from "#/trigger/convex";
import { AgentUIStream } from "#/trigger/streams";

function triggerLog(level: string, text: string, attributes: Record<string, unknown>) {
  switch (level) {
    case "FATAL":
    case "ERROR":
      return logger.error(text, attributes);
    case "WARN":
      return logger.warn(text, attributes);
    case "INFO":
      return logger.info(text, attributes);
    default:
      return logger.debug(text, attributes);
  }
}

const TriggerLogger = Logger.layer([
  Logger.map(Logger.formatStructured, ({ level, message, annotations, cause }) => {
    const [text, ...details] = Array.isArray(message) ? message : [message];
    triggerLog(level, String(text), {
      ...annotations,
      ...(details.length > 0 && { details }),
      ...(cause !== undefined && { cause }),
    });
  }),
]);

export const WorkerLayer = Layer.mergeAll(AgentLayer, AgentConvex.layer, AgentUIStream.layer, DockSocketLayer, TriggerLogger).pipe(
  Layer.provideMerge(ServiceClientsLayer),
);

export const WorkerRuntime = ManagedRuntime.make(WorkerLayer, { memoMap: appMemoMap });
