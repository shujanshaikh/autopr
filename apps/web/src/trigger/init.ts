const errors: { prepareStackTrace?: typeof Error.prepareStackTrace } = Error;
const format = errors.prepareStackTrace;
errors.prepareStackTrace = undefined;
try {
  await import("effect/Effect");
  const stream = new TransformStream();
  stream.readable.getReader().releaseLock();
  stream.writable.getWriter().releaseLock();
} finally {
  errors.prepareStackTrace = format;
}

export {};
