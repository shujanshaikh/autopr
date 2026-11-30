import type { ModelMessage } from "ai";

import type { ComputerToolOptions } from "./tools/computer";

const DEMO_RECORDING_INSTRUCTIONS =
  "Demo mode is enabled for this thread. A completed browser demo recording is a required deliverable for this turn. After completing and validating the requested work, use the computer tool inside the selected sandbox to open the browser preview in Google Chrome and record a concise final demo video with the retained recording actions. Inspect the live screen before interacting, wait for the app to be ready, and rehearse the shortest useful demonstration path before starting the recording. Give start_recording and stop_recording the same concise descriptive title. Do not finish the turn until stop_recording returns the completed recording metadata. If a recording action fails, inspect the computer status and retry once when safe. Stop recording promptly. The chat UI embeds the recording automatically from tool output; do not print raw recording URLs, IDs, file paths, or metadata unless the user explicitly asks for them. Skip recording only when no meaningful browser preview is technically possible after checking the available project and desktop state, and explain the concrete blocker.";

const MENTIONED_COMPUTER_USE_INSTRUCTIONS =
  "The user's latest message mentions computer use. Use the computer tool only if that message asks you to use it, for example \"use computer use to test\". If it declines computer use or only talks about it, such as work on a computer use feature, do not use the computer tool or control the desktop or a browser. When you do use it, do not start a screen recording; start_recording is unavailable until demo mode is enabled for this thread.";

const NO_COMPUTER_USE_INSTRUCTIONS =
  "Computer use is off for this turn because the user did not ask for it. Do not control the desktop or a browser, including through shell commands. If checking the UI would help, say so; the user can ask for computer use in their next message.";

const COMPUTER_USE_MENTION = /\bcomputer[\s-]use\b|\b(?:use|using|with|via|through)\s+(?:the\s+|your\s+|a\s+)?[`"']?computer\b/i;

export interface ComputerUsePolicy {
  computer: false | ComputerToolOptions;
  instructions: string;
}

function messageText(message: ModelMessage) {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
}

export function mentionsComputerUse(messages: readonly ModelMessage[]) {
  const latest = messages.findLast((message) => message.role === "user");
  return latest ? COMPUTER_USE_MENTION.test(messageText(latest)) : false;
}

export function computerUsePolicy(settings: {
  mentioned: boolean;
  demoEnabled: boolean;
}): ComputerUsePolicy {
  if (settings.demoEnabled) return { computer: { recordingEnabled: true }, instructions: DEMO_RECORDING_INSTRUCTIONS };
  return settings.mentioned
    ? { computer: { recordingEnabled: false }, instructions: MENTIONED_COMPUTER_USE_INSTRUCTIONS }
    : { computer: false, instructions: NO_COMPUTER_USE_INSTRUCTIONS };
}
