/** Caps an error before it is stored on a document; stack traces pass a larger limit. */
export function boundedError(message: string, maxLength = 700) {
  return message.slice(0, maxLength);
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
