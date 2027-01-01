import { isUuid } from "@/lib/identifiers";

export const CALL_DEVICE_SESSION_HEADER = "x-scriboo-call-session";
export const CALL_OWNERSHIP_CHANNEL = "scriboo-call-ownership-v1";

export const getBrowserCallSessionId = () => {
  const key = "scriboo-call-session-id";
  const existing = window.sessionStorage.getItem(key);
  if (existing) return existing;
  const sessionId = crypto.randomUUID();
  window.sessionStorage.setItem(key, sessionId);
  return sessionId;
};

export const isValidCallSessionId = isUuid;
