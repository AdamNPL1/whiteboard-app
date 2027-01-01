import { NextRequest, NextResponse } from "next/server";
import { readBoundedJson, requestBodyTooLarge } from "@/lib/request-body";

import { isValidEmail, normalizeEmail } from "@/lib/auth-utils";
import { ensureProfileForSupabaseUser } from "@/lib/profile-store";
import { mapSupabaseUserToAppUser } from "@/lib/supabase-auth";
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
        password?: string;
        turnstileToken?: string;
      }
    | null;
  const email = normalizeEmail(body?.email ?? "");
  const password = typeof body?.password === "string" ? body.password : "";

  const rateLimit = await enforceRateLimit(request, {
    action: "auth-login",
    limit: 10,
    windowSeconds: 10 * 60,
    identifiers: [email],
  });
  if (!rateLimit.allowed) return rateLimitResponse(rateLimit);

  if (!isValidEmail(email) || !password) {
    return NextResponse.json(
      { error: "Enter your email and password." },
      { status: 400 }
    );
  }

  if (!(await verifyTurnstileToken(request, body?.turnstileToken))) {
    return NextResponse.json(
      { error: "Complete the security check and try again." },
      { status: 400 }
    );
  }

  const responseCookies: Array<{
    name: string;
    value: string;
    options: Parameters<NextResponse["cookies"]["set"]>[2];
  }> = [];
  const supabase = createSupabaseServerAuthClient({
    getAll: () => request.cookies.getAll(),
    setAll: (cookiesToSet) => {
      cookiesToSet.forEach(({ name, value, options }) => {
        responseCookies.push({ name, value, options });
      });
    },
  });
  const {
    data: { user },
    error,
  } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error || !user) {
    if (error) {
      console.error("Supabase password login failed", {
        message: error.message,
        status: error.status,
        code: error.code,
      });
    }
    if (
      error?.code === "email_not_confirmed" ||
      error?.message?.toLowerCase().includes("email not confirmed") ||
      error?.message?.toLowerCase().includes("email not verified")
    ) {
      return NextResponse.json(
        {
          error: "Please verify your email before logging in.",
          needsVerification: true,
        },
        { status: 403 }
      );
    }

    return NextResponse.json(
      { error: "Email or password is incorrect." },
      { status: 401 }
    );
  }

  const { data: factors, error: factorsError } = await supabase.auth.mfa.listFactors();
  if (factorsError) {
    return NextResponse.json({ error: "Could not verify account security settings." }, { status: 500 });
  }
  const verifiedFactor = factors.totp.find((factor) => factor.status === "verified");
  if (verifiedFactor) {
    const response = NextResponse.json({ ok: true, needsMfa: true, factorId: verifiedFactor.id });
    responseCookies.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
    return response;
  }

  const profile = await ensureProfileForSupabaseUser(supabase, user);
  const appUser = profile ?? mapSupabaseUserToAppUser(user);
  const response = NextResponse.json({
    ok: true,
    user: appUser,
  });

  responseCookies.forEach(({ name, value, options }) => {
    response.cookies.set(name, value, options);
  });

  return response;
}
