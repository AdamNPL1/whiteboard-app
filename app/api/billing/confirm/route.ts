import { NextRequest, NextResponse } from "next/server";
import { readBoundedJson, requestBodyTooLarge } from "@/lib/request-body";
import { reportOperationalError } from "@/lib/monitoring";
import Stripe from "stripe";

import { getWorkspaceAccess } from "@/lib/board-store";
import { ensureProfileForSupabaseUser } from "@/lib/profile-store";
import { getSupabaseServiceRoleClient, createSupabaseServerAuthClient } from "@/lib/supabase-server";
import { enforceRateLimit, rateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";

const getCurrentPeriodEndIso = (subscription: Stripe.Subscription | null) =>
  typeof subscription?.items.data[0]?.current_period_end === "number"
    ? new Date(subscription.items.data[0].current_period_end * 1000).toISOString()
    : null;

const getScheduledCancelAtIso = (subscription: Stripe.Subscription | null) =>
  typeof subscription?.cancel_at === "number"
    ? new Date(subscription.cancel_at * 1000).toISOString()
    : null;

const getCancellationScheduledFlag = (subscription: Stripe.Subscription | null) =>
  Boolean(
    subscription?.cancel_at_period_end ||
      (typeof subscription?.cancel_at === "number" &&
        subscription.cancel_at * 1000 > Date.now())
  );

const getEffectiveSubscriptionEndIso = (subscription: Stripe.Subscription | null) =>
  getScheduledCancelAtIso(subscription) ?? getCurrentPeriodEndIso(subscription);

const normalizePlan = (value: string | null | undefined) => {
  if (value === "pro" || value === "master") {
    return value;
  }

  return "basic";
};

const normalizeSubscriptionStatus = (
  value: string | null | undefined
) => {
  if (
    value === "trialing" ||
    value === "active" ||
    value === "past_due" ||
    value === "canceled"
  ) {
    return value;
  }

  return "active";
};

export async function POST(request: NextRequest) {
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
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const rateLimit = await enforceRateLimit(request, {
    action: "billing-confirm",
    limit: 12,
    windowSeconds: 10 * 60,
    identifiers: [user.id],
  });
  if (!rateLimit.allowed) return rateLimitResponse(rateLimit);

  const profile = await ensureProfileForSupabaseUser(supabase, user);

  if (!profile) {
    return NextResponse.json(
      { error: "Could not load your billing profile." },
      { status: 500 }
    );
  }

  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

  if (!stripeSecretKey) {
    return NextResponse.json(
      { error: "Billing confirmation is temporarily unavailable." },
      { status: 500 }
    );
  }

  const parsedBody = await readBoundedJson(request, 4 * 1024);
  if (parsedBody.tooLarge) return requestBodyTooLarge();
  const body = parsedBody.value as
    | {
        sessionId?: string;
      }
    | null;
  const sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";

  if (!sessionId) {
    return NextResponse.json(
      { error: "Missing Stripe session ID." },
      { status: 400 }
    );
  }

  const stripe = new Stripe(stripeSecretKey);

  let session: Stripe.Checkout.Session;

  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["subscription"],
    });
  } catch (error) {
    reportOperationalError(error, { area: "stripe", operation: "checkout-confirmation" });
    return NextResponse.json(
      { error: "Could not load the Stripe checkout session." },
      { status: 500 }
    );
  }

  const sessionUserId =
    typeof session.client_reference_id === "string"
      ? session.client_reference_id
      : typeof session.metadata?.userId === "string"
      ? session.metadata.userId
      : "";

  if (sessionUserId !== user.id) {
    return NextResponse.json(
      { error: "This checkout session does not belong to the current user." },
      { status: 403 }
    );
  }

  if (session.status !== "complete") {
    return NextResponse.json(
      { error: "Stripe checkout is not completed yet." },
      { status: 400 }
    );
  }


  if (
    session.payment_status !== "paid" &&
    session.payment_status !== "no_payment_required"
  ) {
    return NextResponse.json(
      { error: "Stripe has not confirmed the payment yet. Try again shortly." },
      { status: 409 }
    );
  }

  const subscription =
    typeof session.subscription === "object" && session.subscription
      ? session.subscription
      : null;

  if (
    !subscription ||
    (subscription.status !== "active" && subscription.status !== "trialing")
  ) {
    return NextResponse.json(
      { error: "The subscription is not active yet. Try again shortly." },
      { status: 409 }
    );
  }
  const targetPlan = normalizePlan(
    subscription?.metadata?.targetPlan ?? session.metadata?.targetPlan
  );
  const subscriptionStatus = normalizeSubscriptionStatus(subscription?.status);
  const stripeCustomerId =
    typeof session.customer === "string" ? session.customer : null;
  const stripeSubscriptionId =
    typeof session.subscription === "string"
      ? session.subscription
      : session.subscription?.id ?? null;

  const serviceSupabase = getSupabaseServiceRoleClient();
  const now = new Date().toISOString();
  const { error: updateError } = await serviceSupabase
    .from("profiles")
    .update({
      plan: targetPlan,
      subscription_status: subscriptionStatus,
      subscription_cancel_at_period_end: getCancellationScheduledFlag(subscription),
      subscription_current_period_end: getEffectiveSubscriptionEndIso(subscription),
      stripe_customer_id: stripeCustomerId,
      stripe_subscription_id: stripeSubscriptionId,
      updated_at: now,
    })
    .eq("id", user.id);

  if (updateError) {
    reportOperationalError(updateError, { area: "billing", operation: "update-confirmed-subscription" });
    return NextResponse.json(
      { error: "Could not update your subscription. Please try again shortly." },
      { status: 500 }
    );
  }

  const access = getWorkspaceAccess(targetPlan, subscriptionStatus);

  const response = NextResponse.json(
    {
      ok: true,
      plan: targetPlan,
      subscriptionStatus,
      maxBoards: Number.isFinite(access.maxBoards) ? access.maxBoards : null,
    },
    { status: 200 }
  );

  responseCookies.forEach(({ name, value, options }) => {
    response.cookies.set(name, value, options);
  });

  return response;
}
