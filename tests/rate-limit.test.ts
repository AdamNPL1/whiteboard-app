import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), report: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServiceRoleClient: () => ({ rpc: mocks.rpc }),
}));
vi.mock("@/lib/monitoring", () => ({ reportOperationalMessage: mocks.report }));

import { enforceRateLimit, rateLimitResponse } from "@/lib/rate-limit";

const request = new NextRequest("https://scribooapp.com/api/auth/login");
const options = { action: "auth-login", limit: 1, windowSeconds: 60 };

describe("shared rate limiter", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV", "production");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("allows requests approved by Supabase", async () => {
    mocks.rpc.mockResolvedValue({ data: [{ allowed: true, retry_after_seconds: 30 }], error: null });
    expect(await enforceRateLimit(request, options)).toMatchObject({ allowed: true });
  });

  it("returns 429 with the retry interval when the shared limit is reached", async () => {
    mocks.rpc.mockResolvedValue({ data: [{ allowed: false, retry_after_seconds: 30 }], error: null });
    const response = rateLimitResponse(await enforceRateLimit(request, options));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
  });

  it.each([
    { data: null, error: { code: "PGRST202" } },
    { data: [], error: null },
  ])("returns an uncached 503 when Supabase supplies no decision", async (rpcResult) => {
    mocks.rpc.mockResolvedValue(rpcResult);
    const result = await enforceRateLimit(request, options);
    const response = rateLimitResponse(result);
    expect(result.allowed).toBe(false);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(mocks.report).toHaveBeenCalledExactlyOnceWith(
      "Distributed rate limiter unavailable",
      expect.objectContaining({ statusCode: 503 }),
    );
  });

  it("keeps local limits available during development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    mocks.rpc.mockRejectedValue(new Error("Database unavailable"));
    const localOptions = { ...options, action: "development-fallback" };
    expect((await enforceRateLimit(request, localOptions)).allowed).toBe(true);
    expect(rateLimitResponse(await enforceRateLimit(request, localOptions)).status).toBe(429);
  });
});
