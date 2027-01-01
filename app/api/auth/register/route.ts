import { NextRequest, NextResponse } from "next/server";
import { readBoundedJson, requestBodyTooLarge } from "@/lib/request-body";

import { isValidEmail, normalizeEmail } from "@/lib/auth-utils";
import { ensureProfileForSupabaseUser } from "@/lib/profile-store";
import { mapSupabaseUserToAppUser } from "@/lib/supabase-auth";
import { createSupabaseServerAuthClient } from "@/lib/supabase-server";
import { enforceRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { PRIVACY_VERSION, TERMS_VERSION } from "@/lib/legal";
import { verifyTurnstileToken } from "@/lib/turnstile";
import { getPasswordPolicyError } from "@/lib/password-policy";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const parsedBody = await readBoundedJson(request, 16 * 1024);
  if (parsedBody.tooLarge) return requestBodyTooLarge();
  const body = parsedBody.value as
    | {
        name?: string;
        email?: string;
        password?: string;
        confirmPassword?: string;
        acceptedLegal?: boolean;
        turnstileToken?: string;
      }
    | null;
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const email = normalizeEmail(body?.email ?? "");
  const password = typeof body?.password === "string" ? body.password : "";
  const confirmPassword = typeof body?.confirmPassword === "string" ? body.confirmPassword : "";
  const acceptedLegal = body?.acceptedLegal === true;

  const rateLimit = await enforceRateLimit(request, {
    action: "auth-register",
    limit: 5,
    windowSeconds: 60 * 60,
    identifiers: [email],
  });
  if (!rateLimit.allowed) return rateLimitResponse(rateLimit);

  if (name.length < 2) {
    return NextResponse.json(
      { error: "Enter your name." },
      { status: 400 }
    );
  }

  if (!isValidEmail(email)) {
    return NextResponse.json(
      { error: "Enter a valid email address." },
      { status: 400 }
    );
  }

  const passwordPolicyError = getPasswordPolicyError(password);
  if (passwordPolicyError) {
    return NextResponse.json(
      { error: passwordPolicyError },
      { status: 400 }
    );
  }

  if (password !== confirmPassword) {
    return NextResponse.json(
      { error: "Passwords must match." },
      { status: 400 }
    );
  }

  if (!acceptedLegal) {
    return NextResponse.json(
      { error: "Accept the Terms of Service and Privacy Policy to continue." },
      { status: 400 }
    );
  }

  if (!(await verifyTurnstileToken(request, body?.turnstileToken))) {
    return NextResponse.json(
      { error: "Complete the security check and try again." },
      { status: 400 }
    );
  }

  const legalAcceptedAt = new Date().toISOString();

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
    data: { user, session },
    error,
  } = await supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: `${request.nextUrl.origin}/auth/callback?next=${encodeURIComponent("/custom?welcome=created")}`,
      data: {
        name,
        legal_accepted_at: legalAcceptedAt,
        terms_version: TERMS_VERSION,
        privacy_version: PRIVACY_VERSION,
      },
    },
  });

  if (error) {
    console.error("Supabase sign-up failed", {
      message: error.message,
      status: error.status,
      code: error.code,
    });
    const errorMessage = error.message.toLowerCase();

    if (
      error.code === "user_already_exists" ||
      error.code === "email_exists" ||
      errorMessage.includes("already registered") ||
      errorMessage.includes("already been registered") ||
      errorMessage.includes("user already exists")
    ) {
      return NextResponse.json({ ok: true, email, user: null, message: "Check your email to confirm your account." });
    }

    if (
      errorMessage.includes("password") &&
      (errorMessage.includes("weak") || errorMessage.includes("strength"))
    ) {
      return NextResponse.json(
        { error: "This password does not meet the security requirements." },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: "Could not create your account." },
      { status: 500 }
    );
  }

  const appUser =
    session && user
      ? await ensureProfileForSupabaseUser(supabase, user)
      : mapSupabaseUserToAppUser(user);
  const response = NextResponse.json({
    ok: true,
    email,
    user: session && appUser ? appUser : null,
    message:
      session && appUser
        ? "Account created successfully."
        : "Check your email to confirm your account.",
  });

  responseCookies.forEach(({ name, value, options }) => {
    response.cookies.set(name, value, options);
  });

  return response;
}
