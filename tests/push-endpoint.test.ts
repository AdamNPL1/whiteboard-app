import { describe, expect, it } from "vitest";
import { isBrowserPushEndpoint } from "@/lib/push-endpoint";

describe("browser push endpoint validation", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/subscription",
    "https://updates.push.services.mozilla.com/wpush/v2/subscription",
    "https://web.push.apple.com/Q/subscription",
    "https://wns2-example.notify.windows.com/push/subscription",
  ])("accepts a browser notification service", (endpoint) => {
    expect(isBrowserPushEndpoint(endpoint)).toBe(true);
  });

  it.each([
    "https://example.com/notifications",
    "http://fcm.googleapis.com/notifications",
    "https://fcm.googleapis.com:444/notifications",
    undefined,
  ])("rejects unsupported subscription destinations", (endpoint) => {
    expect(isBrowserPushEndpoint(endpoint)).toBe(false);
  });
});
