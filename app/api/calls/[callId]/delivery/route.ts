import { NextRequest, NextResponse } from "next/server";
import { isUuid } from "@/lib/identifiers";
import { enforceRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { acknowledgeIncomingBoardCall } from "@/lib/call-store";
import { getSupabaseUserFromRequest } from "@/lib/supabase-auth";

export const runtime = "nodejs";
export async function POST(request: NextRequest, context: { params: Promise<{ callId: string }> }) {
  const user = await getSupabaseUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  const { callId } = await context.params;
  if (!isUuid(callId)) return NextResponse.json({ error: "Call not found." }, { status: 404 });

  const rateLimit = await enforceRateLimit(request, {
    action: "call-delivery",
    limit: 120,
    windowSeconds: 60,
    identifiers: [user.id],
  });
  if (!rateLimit.allowed) return rateLimitResponse(rateLimit);
  try {
    const call = await acknowledgeIncomingBoardCall(callId, user.id);
    return NextResponse.json({ acknowledged: true, call, serverNow: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Call not found." }, { status: 404 });
  }
}
