import { randomBytes } from "crypto";
import { after, NextRequest, NextResponse } from "next/server";

import { enqueueEmail, type EmailJob } from "@/lib/email-queue";
import { attemptInitialEmailDelivery } from "@/lib/email-delivery";
import { createSupabaseServerAuthClient } from "@/lib/supabase-server";
import { enforceRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { reportOperationalError } from "@/lib/monitoring";
import { verifyTurnstileToken } from "@/lib/turnstile";

export const runtime = "nodejs";
export const maxDuration = 60;

const categories = new Set([
  "Billing",
  "Login",
  "Lost data",
  "Cancellation",
  "Withdrawal / refund",
  "Complaint",
  "Privacy",
  "Other",
]);

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Allow JSON escaping of the full message and room for the verification token.
const maxRequestBytes = 40 * 1024;
const tooLarge = () =>
  NextResponse.json({ error: "Support request is too large." }, { status: 413 });

export async function POST(request: NextRequest) {
  if (Number(request.headers.get("content-length")) > maxRequestBytes) {
    return tooLarge();
  }

  let body: unknown;
  const reader = request.body?.getReader();
  try {
    const decoder = new TextDecoder();
    let bytes = 0;
    let json = "";
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxRequestBytes) {
          void reader.cancel().catch(() => {});
          return tooLarge();
        }
        json += decoder.decode(value, { stream: true });
      }
    }
    body = JSON.parse(json + decoder.decode());
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  } finally {
    reader?.releaseLock();
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  const data = body as Record<string, unknown>;
  const email = typeof data.email === "string" ? data.email.trim() : "";
  const subject = typeof data.subject === "string" ? data.subject.trim() : "";
  const category = typeof data.category === "string" ? data.category.trim() : "";
  const message = typeof data.message === "string" ? data.message.trim() : "";

  const rateLimit = await enforceRateLimit(request, {
    action: "support-request",
    limit: 5,
    windowSeconds: 60 * 60,
    identifiers: [email],
  });
  if (!rateLimit.allowed) return rateLimitResponse(rateLimit);

  if (!emailPattern.test(email) || email.length > 254) {
    return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  }
  if (subject.length < 3 || subject.length > 140) {
    return NextResponse.json({ error: "Subject must be between 3 and 140 characters." }, { status: 400 });
  }
  if (!categories.has(category)) {
    return NextResponse.json({ error: "Choose a valid category." }, { status: 400 });
  }
  if (message.length < 10 || message.length > 5000) {
    return NextResponse.json({ error: "Message must be between 10 and 5,000 characters." }, { status: 400 });
  }

  const token = typeof data.turnstileToken === "string" ? data.turnstileToken : undefined;
  if (!(await verifyTurnstileToken(request, token))) {
    return NextResponse.json(
      { error: "Security verification failed. Please try again or email support@scribooapp.com." },
      { status: 403 }
    );
  }

  const supabase = createSupabaseServerAuthClient({ getAll: () => request.cookies.getAll() });
  const { data: { user } } = await supabase.auth.getUser();
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const ticketNumber = `SUP-${date}-${randomBytes(3).toString("hex").toUpperCase()}`;

  const job: EmailJob = {
    kind: "support_request",
    payload: {
      ticketNumber,
      requesterEmail: email,
      subject,
      category,
      message,
      accountId: user?.id,
    },
  };
  try {
    await enqueueEmail(job);
  } catch (error) {
    console.error("Support request email failed", error);
    reportOperationalError(error, { area: "email", operation: "support-request" });
    return NextResponse.json(
      { error: "We could not send your request right now. Please try again shortly." },
      { status: 503 }
    );
  }

  after(async () => {
    try {
      await attemptInitialEmailDelivery(job);
    } catch (error) {
      reportOperationalError(error, { area: "email", operation: "initial-support-delivery" });
    }
  });

  return NextResponse.json({ ok: true, ticketNumber });
}
