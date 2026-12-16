import { Webhook } from 'svix';
import { headers } from 'next/headers';
import { WebhookEvent } from '@clerk/nextjs/server';
import { getSupabaseServiceClient } from '@/lib/supabase';
import { mapClerkRoleToSculra } from '@/lib/authz';

class RetryableWebhookSyncError extends Error {
  public readonly statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = 'RetryableWebhookSyncError';
  }
}

async function resolveSvixHeaders(req: Request): Promise<{
  svixId: string | null;
  svixTimestamp: string | null;
  svixSignature: string | null;
}> {
  let reqId = req.headers.get('svix-id');
  let reqTs = req.headers.get('svix-timestamp');
  let reqSig = req.headers.get('svix-signature');

  if (!reqId || !reqTs || !reqSig) {
    try {
      const headerPayload = await headers();
      reqId = reqId || headerPayload.get('svix-id');
      reqTs = reqTs || headerPayload.get('svix-timestamp');
      reqSig = reqSig || headerPayload.get('svix-signature');
    } catch {
      // Called outside Next request store (e.g. unit tests passing Request directly)
    }
  }

  return {
    svixId: reqId,
    svixTimestamp: reqTs,
    svixSignature: reqSig,
  };
}

/**
 * Next.js Route handler to receive Clerk Webhook triggers.
 * Verifies Svix HMAC against exact raw body text, tracks durable svix-id idempotency,
 * handles out-of-order organization/membership synchronization, and returns retryable
 * errors rather than silently acknowledging incomplete syncs.
 */
export async function POST(req: Request) {
  const WEBHOOK_SECRET = process.env.CLERK_WEBHOOK_SECRET;

  if (!WEBHOOK_SECRET) {
    console.error('[Clerk Webhook]: CLERK_WEBHOOK_SECRET is missing. Skipping verification checks.');
    return new Response('Configuration error: Webhook secret is missing.', { status: 500 });
  }

  // 1. Extract Svix headers
  const { svixId, svixTimestamp, svixSignature } = await resolveSvixHeaders(req);

  if (!svixId || !svixTimestamp || !svixSignature) {
    return new Response('Missing svix signature headers.', { status: 400 });
  }

  // 2. Read raw request body EXACTLY as transmitted (never re-stringify parsed JSON)
  const rawBody = await req.text();
  if (!rawBody) {
    return new Response('Empty webhook payload body.', { status: 400 });
  }

  // 3. Verify signature using Svix SDK against exact raw body
  const wh = new Webhook(WEBHOOK_SECRET);
  let evt: WebhookEvent;

  try {
    evt = wh.verify(rawBody, {
      'svix-id': svixId,
      'svix-timestamp': svixTimestamp,
      'svix-signature': svixSignature,
    }) as WebhookEvent;
  } catch (err) {
    console.error('[Clerk Webhook]: Failed signature verification', err);
    return new Response('Invalid webhook signature.', { status: 400 });
  }

  const { type } = evt;
  const supabase = getSupabaseServiceClient();
  const now = new Date().toISOString();

  // 4. Durable svix-id idempotency claim
  const { data: existingDelivery, error: deliveryLookupErr } = await supabase
    .from('clerk_webhook_events')
    .select('svix_id, status')
    .eq('svix_id', svixId)
    .maybeSingle();

  if (deliveryLookupErr) {
    console.error('[Clerk Webhook]: Failed checking webhook idempotency ledger:', deliveryLookupErr.message);
    return new Response('Webhook delivery ledger unavailable.', { status: 503 });
  }

  if (existingDelivery?.status === 'PROCESSED') {
    return new Response('Event already processed.', { status: 200 });
  }

  if (existingDelivery?.status === 'PROCESSING') {
    return new Response('Event delivery already in progress.', { status: 200 });
  }

  if (existingDelivery?.status === 'FAILED') {
    const { error: claimRetryErr } = await supabase
      .from('clerk_webhook_events')
      .update({ status: 'PROCESSING', error_message: null })
      .eq('svix_id', svixId)
      .eq('status', 'FAILED');
    if (claimRetryErr) {
      return new Response('Failed claiming retry delivery lock.', { status: 503 });
    }
  } else {
    const { error: claimInsertErr } = await supabase
      .from('clerk_webhook_events')
      .insert({
        svix_id: svixId,
        event_type: type,
        status: 'PROCESSING',
      });

    if (claimInsertErr) {
      if ((claimInsertErr as any).code === '23505') {
        return new Response('Event already claimed by concurrent delivery.', { status: 200 });
      }
      console.error('[Clerk Webhook]: Failed inserting webhook idempotency claim:', claimInsertErr.message);
      return new Response('Failed recording webhook delivery state.', { status: 503 });
    }
  }

  try {
    switch (type) {
      case 'user.created':
      case 'user.updated': {
        const u = evt.data;
        const displayName = `${u.first_name || ''} ${u.last_name || ''}`.trim() || 'Developer';
        const { error } = await supabase
          .from('profiles')
          .upsert(
            {
              clerk_user_id: u.id,
              display_name: displayName,
              avatar_url: u.image_url || '',
              updated_at: now,
            },
            { onConflict: 'clerk_user_id' }
          );
        if (error) throw error;
        break;
      }

      case 'user.deleted': {
        const u = evt.data;
        const { error: membRevokeErr } = await supabase
          .from('organization_memberships')
          .update({ status: 'removed', updated_at: now })
          .eq('clerk_user_id', u.id);
        if (membRevokeErr) throw membRevokeErr;

        const { error } = await supabase
          .from('profiles')
          .delete()
          .eq('clerk_user_id', u.id);
        if (error) throw error;
        break;
      }

      case 'organization.created':
      case 'organization.updated': {
        const org = evt.data as any;
        const { error } = await supabase
          .from('organizations')
          .upsert(
            {
              clerk_organization_id: org.id,
              name: org.name || 'Workspace Organization',
              slug: org.slug || org.id,
              logo_url: org.image_url || org.logo_url || '',
              updated_at: now,
            },
            { onConflict: 'clerk_organization_id' }
          );
        if (error) throw error;
        break;
      }

      case 'organization.deleted': {
        const org = evt.data as any;
        if (org?.id) {
          const { error } = await supabase
            .from('organizations')
            .delete()
            .eq('clerk_organization_id', org.id);
          if (error) throw error;
        }
        break;
      }

      case 'organizationMembership.created':
      case 'organizationMembership.updated': {
        const memb = evt.data;
        const mappedRole = (mapClerkRoleToSculra(memb.role) || 'DEVELOPER').toLowerCase();

        const { data: dbOrg, error: orgLookupErr } = await supabase
          .from('organizations')
          .select('id')
          .eq('clerk_organization_id', memb.organization.id)
          .maybeSingle();

        if (orgLookupErr) throw orgLookupErr;
        if (!dbOrg) {
          throw new RetryableWebhookSyncError(
            `Parent organization "${memb.organization.id}" is not yet synced; delivery will retry.`
          );
        }

        const { error } = await supabase
          .from('organization_memberships')
          .upsert(
            {
              organization_id: dbOrg.id,
              clerk_user_id: memb.public_user_data.user_id,
              role: mappedRole,
              status: 'active',
              updated_at: now,
            },
            { onConflict: 'organization_id,clerk_user_id' }
          );
        if (error) throw error;
        break;
      }

      case 'organizationMembership.deleted': {
        const memb = evt.data;
        const { data: dbOrg, error: orgLookupErr } = await supabase
          .from('organizations')
          .select('id')
          .eq('clerk_organization_id', memb.organization.id)
          .maybeSingle();

        if (orgLookupErr) throw orgLookupErr;
        if (dbOrg) {
          const { error } = await supabase
            .from('organization_memberships')
            .upsert(
              {
                organization_id: dbOrg.id,
                clerk_user_id: memb.public_user_data.user_id,
                role: (mapClerkRoleToSculra(memb.role) || 'VIEWER').toLowerCase(),
                status: 'removed',
                updated_at: now,
              },
              { onConflict: 'organization_id,clerk_user_id' }
            );
          if (error) throw error;
        }
        break;
      }

      default:
        console.log(`[Clerk Webhook]: Unhandled event trigger: "${type}"`);
    }

    const { error: markProcessedErr } = await supabase
      .from('clerk_webhook_events')
      .update({
        status: 'PROCESSED',
        error_message: null,
        processed_at: new Date().toISOString(),
      })
      .eq('svix_id', svixId);

    if (markProcessedErr) {
      throw markProcessedErr;
    }

    return new Response('Event processed.', { status: 200 });
  } catch (err: any) {
    const safeMsg = err?.message || 'Internal processing error';
    try {
      await supabase
        .from('clerk_webhook_events')
        .update({
          status: 'FAILED',
          error_message: String(safeMsg).slice(0, 500),
        })
        .eq('svix_id', svixId);
    } catch {
      // Do not mask primary retryable failure
    }

    const status = err instanceof RetryableWebhookSyncError ? 503 : 500;
    console.error(`[Clerk Webhook Error]: Error processing event "${type}":`, safeMsg);
    return new Response(`Webhook sync error: ${safeMsg}`, { status });
  }
}
