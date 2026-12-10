import type {
  DynamicToolUIPart,
  FileUIPart,
  ReasoningUIPart,
  TextUIPart,
  ToolUIPart,
  UIDataTypes,
  UIMessagePart,
  UITools,
} from "ai";

export function isTextUIPart(part: UIMessagePart<UIDataTypes, UITools>): part is TextUIPart {
  return part.type === "text";
}

export function isFileUIPart(part: UIMessagePart<UIDataTypes, UITools>): part is FileUIPart {
  return part.type === "file";
}

export function isReasoningUIPart(part: UIMessagePart<UIDataTypes, UITools>): part is ReasoningUIPart {
  return part.type === "reasoning";
}

export function isToolUIPart<TOOLS extends UITools>(
  part: UIMessagePart<UIDataTypes, TOOLS>,
): part is ToolUIPart<TOOLS> | DynamicToolUIPart {
  return part.type.startsWith("tool-") || part.type === "dynamic-tool";
}

export function getToolName(part: ToolUIPart<UITools> | DynamicToolUIPart): string {
  return part.type === "dynamic-tool" ? part.toolName : part.type.split("-").slice(1).join("-");
}
