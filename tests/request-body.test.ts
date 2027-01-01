import { describe, expect, it } from "vitest";
import { readBoundedJson } from "@/lib/request-body";

const bodyRequest = (body: string, contentLength?: number) =>
  new Request("https://scribooapp.com/api/support", {
    method: "POST",
    body,
    headers: contentLength === undefined ? undefined : { "content-length": String(contentLength) },
  });

describe("bounded JSON requests", () => {
  it("accepts JSON at the byte limit and counts multibyte characters", async () => {
    const value = { message: "żą" };
    const body = JSON.stringify(value);
    const bytes = new TextEncoder().encode(body).byteLength;

    expect(await readBoundedJson(bodyRequest(body), bytes)).toEqual({ tooLarge: false, value });
    expect(await readBoundedJson(bodyRequest(body), bytes - 1)).toEqual({ tooLarge: true });
  });

  it("enforces the actual byte limit when the declared size is smaller", async () => {
    expect(await readBoundedJson(bodyRequest('{"ok":true}', 2), 8)).toEqual({ tooLarge: true });
  });

  it("rejects a declared oversized body before reading it", async () => {
    const request = bodyRequest('{"ok":true}', 100);
    expect(await readBoundedJson(request, 50)).toEqual({ tooLarge: true });
    expect(request.bodyUsed).toBe(false);
  });

  it("preserves the fallback for malformed JSON", async () => {
    expect(await readBoundedJson(bodyRequest("{"), 8)).toEqual({ tooLarge: false, value: null });
  });
});
