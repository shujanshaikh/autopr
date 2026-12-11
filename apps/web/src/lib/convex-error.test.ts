import { ConvexError } from "convex/values";
import { describe, expect, it } from "vite-plus/test";

import { convexErrorMessage } from "./convex-error";

const thrownByClient = (data: Record<string, string>) => {
  const error = new ConvexError<string | Record<string, string>>("[CONVEX M(threads:create)] [Request ID: 1] Server Error\n  Called by client");
  error.data = data;
  return error;
};

describe("convexErrorMessage", () => {
  it("shows the sentence the backend wrote", () => {
    const error = thrownByClient({ code: "DEVICE_NOT_FOUND", message: "This device is not paired with your account." });
    expect(convexErrorMessage(error, "Could not create a thread.")).toBe("This device is not paired with your account.");
  });

  it("never shows a bare code or Convex's own error text", () => {
    expect(convexErrorMessage(thrownByClient({ code: "DEVICE_NOT_FOUND" }), "Could not create a thread.")).toBe("Could not create a thread.");
    const unexpected = new Error("[CONVEX M(devices:rename)] [Request ID: 1] Server Error\n  Called by client");
    expect(convexErrorMessage(unexpected, "Could not rename the device.")).toBe("Could not rename the device.");
  });

  it("keeps the message of any other error", () => {
    expect(convexErrorMessage(new Error("Could not stop the work on this thread."))).toBe("Could not stop the work on this thread.");
  });
});
