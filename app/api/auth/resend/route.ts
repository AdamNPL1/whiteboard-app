import { NextRequest, NextResponse } from "next/server";
import { readBoundedJson, requestBodyTooLarge } from "@/lib/request-body";

import { isValidEmail, normalizeEmail } from "@/lib/auth-utils";
import { createSupabaseServerAuthClient } from "@/lib/supabase-server";
import { enforceRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { verifyTurnstileToken } from "@/lib/turnstile";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const parsedBody = await readBoundedJson(request, 16 * 1024);
  if (parsedBody.tooLarge) return requestBodyTooLarge();
  const body = parsedBody.value as
    | {
        email?: string;
        turnstileToken?: string;
      }
    | null;
  const email = normalizeEmail(body?.email ?? "");

  const rateLimit = await enforceRateLimit(request, {
    action: "auth-resend-confirmation",
    limit: 3,
    windowSeconds: 15 * 60,
    identifiers: [email],
  });
  if (!rateLimit.allowed) return rateLimitResponse(rateLimit);

  if (!isValidEmail(email)) {
    return NextResponse.json(
      { error: "Enter a valid email address." },
      { status: 400 }
    );
  }

  if (!(await verifyTurnstileToken(request, body?.turnstileToken))) {
    return NextResponse.json(
      { error: "Complete the security check and try again." },
      { status: 400 }
    );
  }

  const supabase = createSupabaseServerAuthClient({
    getAll: () => [],
  });
  const { error } = await supabase.auth.resend({
    type: "signup",
    email,
    options: {
      emailRedirectTo: `${new URL(request.url).origin}/auth/callback?next=/custom`,
    },
  });

  if (error && !["user_not_found", "email_already_confirmed", "over_email_send_rate_limit"].includes(error.code ?? "")) {
    if (error.code === "over_request_rate_limit") {
      return NextResponse.json(
        { error: "Please wait a moment before requesting another email." },
        { status: 429 }
      );
    }

    return NextResponse.json(
      { error: "Could not resend the confirmation email." },
      { status: 400 }
    );
  }

  return NextResponse.json({
    ok: true,
    email,
    message: "If this email has an account awaiting confirmation, check your inbox.",
  });
}
