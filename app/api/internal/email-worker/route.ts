import { NextRequest, NextResponse } from "next/server";
import { processClaimedEmailJob, type ClaimedJob } from "@/lib/email-delivery";
import { reportOperationalError } from "@/lib/monitoring";
import { getSupabaseServiceRoleClient } from "@/lib/supabase-server";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const client = getSupabaseServiceRoleClient();
  const { data, error } = await client.rpc("claim_email_jobs", { p_limit: 10, p_stale_seconds: 900 });
  if (error) return NextResponse.json({ error: "Could not claim email jobs." }, { status: 503 });

  let sent = 0;
  let retried = 0;
  let failed = 0;
  for (const job of (data ?? []) as ClaimedJob[]) {
    try {
      const outcome = await processClaimedEmailJob(client, job);
      if (outcome === "sent") sent += 1;
      else if (outcome === "retried") retried += 1;
      else failed += 1;
    } catch (error) {
      failed += 1;
      reportOperationalError(error, { area: "email", operation: "update-email-queue" });
    }
  }
  await client.from("email_jobs").delete().eq("status", "sent").lt("sent_at", new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString());
  return NextResponse.json({ ok: true, claimed: data?.length ?? 0, sent, retried, failed });
}
