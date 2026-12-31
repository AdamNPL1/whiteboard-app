import "server-only";

import {
  deliverAccountDeletedEmail,
  deliverBoardShareInviteEmail,
  deliverSubscriptionLifecycleEmail,
  deliverSupportRequestEmails,
} from "@/lib/email";
import { getEmailIdempotencyKey, type EmailJob } from "@/lib/email-queue";
import { reportOperationalError } from "@/lib/monitoring";
import { getSupabaseServiceRoleClient } from "@/lib/supabase-server";

export type ClaimedJob = { id: string; kind: EmailJob["kind"]; payload: EmailJob["payload"]; attempts: number };

const deliver = async (job: ClaimedJob) => {
  switch (job.kind) {
    case "board_share_invite": return deliverBoardShareInviteEmail(job.payload as Extract<EmailJob, { kind: "board_share_invite" }>["payload"]);
    case "account_deleted": return deliverAccountDeletedEmail(job.payload as Extract<EmailJob, { kind: "account_deleted" }>["payload"]);
    case "subscription_lifecycle": return deliverSubscriptionLifecycleEmail(job.payload as Extract<EmailJob, { kind: "subscription_lifecycle" }>["payload"]);
    case "support_request": return deliverSupportRequestEmails(job.payload as Extract<EmailJob, { kind: "support_request" }>["payload"]);
    default: throw new Error("UNKNOWN_EMAIL_KIND");
  }
};

type EmailQueueClient = ReturnType<typeof getSupabaseServiceRoleClient>;

export async function processClaimedEmailJob(client: EmailQueueClient, job: ClaimedJob) {
  try {
    await deliver(job);
  } catch (error) {
    const terminal = job.attempts >= 5;
    const delayMinutes = [5, 15, 60, 360][Math.min(Math.max(job.attempts - 1, 0), 3)];
    const { error: updateError } = await client.from("email_jobs").update({
      status: terminal ? "failed" : "pending",
      available_at: new Date(Date.now() + delayMinutes * 60_000).toISOString(),
      processing_started_at: null,
      last_error_code: error instanceof Error ? error.name.slice(0, 80) : "DELIVERY_FAILED",
      updated_at: new Date().toISOString(),
    }).eq("id", job.id).eq("status", "processing").eq("attempts", job.attempts);
    if (updateError) throw new Error(`EMAIL_QUEUE_UPDATE_FAILED:${updateError.code}`);
    if (terminal) {
      reportOperationalError(error, { area: "email", operation: `permanent-failure-${job.kind}` });
      return "failed";
    }
    return "retried";
  }

  const { error } = await client.from("email_jobs").update({
    status: "sent",
    sent_at: new Date().toISOString(),
    processing_started_at: null,
    last_error_code: null,
    updated_at: new Date().toISOString(),
  }).eq("id", job.id).eq("status", "processing").eq("attempts", job.attempts);
  if (error) throw new Error(`EMAIL_QUEUE_UPDATE_FAILED:${error.code}`);
  return "sent";
}

export async function attemptInitialEmailDelivery(job: EmailJob) {
  const client = getSupabaseServiceRoleClient();
  const now = new Date().toISOString();
  // Only one sender can claim the pending row, including when cron runs concurrently.
  const { data, error } = await client.from("email_jobs")
    .update({ status: "processing", attempts: 1, processing_started_at: now, updated_at: now })
    .eq("idempotency_key", getEmailIdempotencyKey(job))
    .eq("status", "pending")
    .eq("attempts", 0)
    .select("id, kind, payload, attempts")
    .maybeSingle();
  if (error) throw new Error(`EMAIL_QUEUE_CLAIM_FAILED:${error.code}`);
  if (data) await processClaimedEmailJob(client, data as ClaimedJob);
}
