/**
 * POST /api/sms/enqueue
 *
 * Validates the authenticated church admin, persists one `pending` row per
 * recipient, then invokes church-najiki-dispatch once per queue ID after commit.
 */

import { after, NextResponse } from 'next/server';
import { createClient as createServerClient, createAdminClient } from '@/lib/supabase/server';
import { describeAccessFailure, verifyChurchAdminAccess } from '@/lib/supabase/church-access';
import { enqueueBroadcast } from '@/lib/queue-actions';
import { dispatchSmsQueueItems } from '@/lib/sms-dispatch';
import { normalizeUgPhone } from '@/lib/utils';
import { readBoundedJson } from '@/lib/http/read-json';
import { checkRateLimit } from '@/lib/security/rate-limit';
import { isSameOriginRequestForHeaders, SMS_BROADCAST_ROLES } from '@/lib/auth-security';
import { isSmsWithinSegmentLimit, smsSegmentCount } from '@/supabase/functions/_shared/sms-length';
import {
  MAX_BROADCAST_REQUEST_BYTES,
  MAX_BROADCAST_SMS_VOLUME,
  MAX_RECIPIENTS_PER_BROADCAST,
} from '@/lib/sms-broadcast-limits';

const MAX_SMS_CHARACTERS = 500;

export async function POST(req: Request) {
  try {
    if (!isSameOriginRequestForHeaders(req.headers.get('origin'), req.headers, req.url)) {
      return NextResponse.json({ error: 'Cross-origin request denied.' }, { status: 403 });
    }
    const parsed = await readBoundedJson<unknown>(req, MAX_BROADCAST_REQUEST_BYTES);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: parsed.status });
    }
    if (!parsed.value || Array.isArray(parsed.value) || typeof parsed.value !== 'object') {
      return NextResponse.json({ error: 'JSON body must be an object.' }, { status: 400 });
    }
    const body = parsed.value as Record<string, unknown>;
    const { message, churchId, recipients, audience } = body;

    // Bound broadcast size before any database query, then validate the actual
    // types rather than relying on client-side form constraints.
    if (typeof message !== 'string' || !message.trim() || Array.from(message).length > MAX_SMS_CHARACTERS || !isSmsWithinSegmentLimit(message) ||
        typeof churchId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(churchId) ||
        !Array.isArray(recipients) || recipients.length === 0 || recipients.length > MAX_RECIPIENTS_PER_BROADCAST) {
      return NextResponse.json(
        { error: 'Provide a message of at most 500 characters and 4 SMS segments, a valid church ID, and 1–2,000 recipients.' },
        { status: 400 },
      );
    }

    // ── Auth ────────────────────────────────────────────────────────────────
    const supabase = await createServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // ── Multi-tenancy & Role guard (MT-04) ──────────────────────────────────
    // Allow Saccos 'member' when the tenant matches; the tenant check, not the
    // role list, is what bounds a workspace. Only the columns the guard reads are
    // selected: an unused column in the list turns schema drift on that column into
    // an access-denied page.
    // One verification path for every privileged read on this route: the
    // service-role key first, the caller's own RLS policy as the discriminator
    // when that comes back empty (RLS without a policy returns 0 rows and no
    // error, which used to be reported to pastors as "you are not an admin").
    const adminSupabaseForAuth = await createAdminClient();
    const verified = await verifyChurchAdminAccess({
      adminClient: adminSupabaseForAuth,
      userClient: supabase,
      userId: user.id,
      churchId: churchId as string,
      allowedRoles: SMS_BROADCAST_ROLES,
    });
    describeAccessFailure('Enqueue', user.id, churchId as string, verified);
    if (verified.outcome.kind !== 'granted') {
      return NextResponse.json(
        { error: 'error' in verified.outcome ? verified.outcome.error : 'Access denied.' },
        { status: verified.outcome.status },
      );
    }

    // Rate-limit by both account and tenant using shared storage in production.
    const accountLimit = await checkRateLimit({ namespace: 'sms-broadcast-account', subject: user.id, limit: 10, windowSeconds: 60 });
    const tenantLimit = await checkRateLimit({ namespace: 'sms-broadcast-tenant', subject: churchId, limit: 5, windowSeconds: 15 * 60 });
    const deniedLimit = !accountLimit.allowed ? accountLimit : tenantLimit;
    if (!accountLimit.allowed || !tenantLimit.allowed) {
      const unavailable = Boolean(deniedLimit.unavailable);
      return NextResponse.json(
        { error: unavailable ? 'SMS protection is temporarily unavailable.' : 'Broadcast limit reached. Please try again later.' },
        { status: unavailable ? 503 : 429, headers: unavailable ? undefined : { 'Retry-After': String(deniedLimit.retryAfterSeconds) } },
      );
    }

    // ── Church config ───────────────────────────────────────────────────────
    // Use admin client — church.churches RLS would block with stale JWT even though tenant is verified above
    const { data: church, error: churchErr } = await adminSupabaseForAuth
      .schema('church')
      .from('churches')
      .select('id, sender_id')
      .eq('id', churchId)
      .maybeSingle();

    if (churchErr || !church) {
      console.error('[Enqueue] Church lookup failed:', churchErr?.message);
      return NextResponse.json({ error: 'Church configuration not found.' }, { status: 404 });
    }

    // ── Server-side Recipient Verification (MT-06 / F-02) ──────────────────────────
    const requestedIds = [...new Set((recipients as unknown[]).flatMap((recipient) => {
      if (!recipient || typeof recipient !== 'object' || Array.isArray(recipient)) return [];
      const id = (recipient as Record<string, unknown>).id;
      return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
        ? [id]
        : [];
    }))];
    if (requestedIds.length === 0 || requestedIds.length !== recipients.length) {
      return NextResponse.json(
        { error: 'Each recipient must be a unique, valid church member or convert ID.' },
        { status: 400 },
      );
    }

    const verifiedRecipients: Array<{ id: string; full_name: string; phone_number: string }> = [];
    // Keep PostgREST `in` filters below common request-URI limits. 2,000 UUIDs
    // in one filter can exceed proxy URL limits even though the JSON body fits.
    const RECIPIENT_LOOKUP_CHUNK_SIZE = 100;
    const RECIPIENT_LOOKUP_CONCURRENCY = 5;
    const idChunks = Array.from({ length: Math.ceil(requestedIds.length / RECIPIENT_LOOKUP_CHUNK_SIZE) }, (_, index) =>
      requestedIds.slice(index * RECIPIENT_LOOKUP_CHUNK_SIZE, (index + 1) * RECIPIENT_LOOKUP_CHUNK_SIZE),
    );
    for (let offset = 0; offset < idChunks.length; offset += RECIPIENT_LOOKUP_CONCURRENCY) {
      const lookupResults = await Promise.all(idChunks.slice(offset, offset + RECIPIENT_LOOKUP_CONCURRENCY).map(async (idChunk) => {
        const [membersRes, convertsRes] = await Promise.all([
          adminSupabaseForAuth
            .schema('church')
            .from('members')
            .select('id, full_name, phone_number')
            .eq('church_id', churchId)
            .in('id', idChunk),
          adminSupabaseForAuth
            .schema('church')
            .from('new_converts')
            .select('id, name, contact')
            .eq('church_id', churchId)
            .in('id', idChunk),
        ]);
        return { membersRes, convertsRes };
      }));

      for (const { membersRes, convertsRes } of lookupResults) {
        if (membersRes.error || convertsRes.error) {
          console.error('[Enqueue] Recipient lookup failed:', membersRes.error?.message ?? convertsRes.error?.message);
          return NextResponse.json({ error: 'Could not verify broadcast recipients. Please try again.' }, { status: 503 });
        }

        const batchRecipients = [
          ...(membersRes.data ?? []).map((member) => ({
            id: member.id,
            full_name: member.full_name,
            phone_number: member.phone_number,
          })),
          // church.new_converts uses the deployed columns `name` and `contact`.
          ...(convertsRes.data ?? []).map((convert) => ({
            id: convert.id,
            full_name: convert.name,
            phone_number: convert.contact,
          })),
        ];
        for (const recipient of batchRecipients) {
          const phoneNumber = normalizeUgPhone(recipient.phone_number);
          if (phoneNumber) {
            verifiedRecipients.push({
              id: recipient.id,
              full_name: recipient.full_name,
              phone_number: phoneNumber,
            });
          }
        }
      }
    }

    if (verifiedRecipients.length === 0) {
      return NextResponse.json({ error: 'No valid authorized recipients found for this church.' }, { status: 400 });
    }

    // Enforce billable SMS segments using the actual personalized body for
    // each recipient, not just the template's segment count.
    let smsVolume = 0;
    for (const recipient of verifiedRecipients) {
      const name = recipient.full_name?.trim() || 'Member';
      const personalizedMessage = message
        .replace(/{name}/gi, name)
        .replace(/{first_name}/gi, name.split(/\s+/)[0] || 'Member');
      if (Array.from(personalizedMessage).length > MAX_SMS_CHARACTERS || !isSmsWithinSegmentLimit(personalizedMessage)) {
        return NextResponse.json({ error: 'A personalized SMS exceeds the 500-character or 4-segment limit.' }, { status: 400 });
      }
      smsVolume += smsSegmentCount(personalizedMessage);
    }
    // A single maximum-size broadcast must fit; further broadcasts and single
    // sends remain bounded by the same hourly account/tenant volume buckets.
    if (smsVolume > MAX_BROADCAST_SMS_VOLUME) {
      return NextResponse.json({ error: 'Hourly SMS volume limit reached.' }, { status: 429 });
    }
    const accountVolumeLimit = await checkRateLimit({
      namespace: 'sms-volume-account', subject: user.id, limit: MAX_BROADCAST_SMS_VOLUME, windowSeconds: 60 * 60,
      cost: smsVolume,
    });
    const tenantVolumeLimit = await checkRateLimit({
      namespace: 'sms-volume-tenant', subject: churchId, limit: MAX_BROADCAST_SMS_VOLUME, windowSeconds: 60 * 60,
      cost: smsVolume,
    });
    const deniedVolumeLimit = !accountVolumeLimit.allowed ? accountVolumeLimit : tenantVolumeLimit;
    if (!accountVolumeLimit.allowed || !tenantVolumeLimit.allowed) {
      const unavailable = Boolean(deniedVolumeLimit.unavailable);
      return NextResponse.json(
        { error: unavailable ? 'SMS protection is temporarily unavailable.' : 'Hourly SMS volume limit reached.' },
        { status: unavailable ? 503 : 429, headers: unavailable ? undefined : { 'Retry-After': String(deniedVolumeLimit.retryAfterSeconds) } },
      );
    }

    // The existing Edge debit RPC performs the authoritative wallet check; no
    // preflight balance read is used to decide whether to enqueue.

    // ── Sender ID ───────────────────────────────────────────────────────────
    const senderId = church.sender_id?.trim() || '';

    // ── Enqueue ─────────────────────────────────────────────────────────────
    const { broadcastId, enqueued, skipped, queueIds } = await enqueueBroadcast({
      tenantId:   churchId,
      message,
      audience:   typeof audience === 'string' ? audience.slice(0, 40) : 'all',
      senderId,
      recipients: verifiedRecipients,
      createdBy:  user.id,
    });

    const { data: { session } } = await supabase.auth.getSession();
    const accessToken = session?.access_token ?? null;

    // Dispatch each durable queue row separately; the Edge request body is only its ID.
    after(async () => {
      const outcomes = await dispatchSmsQueueItems(queueIds, 5, accessToken);
      const deferred = outcomes.filter((outcome) => !outcome.ok || outcome.status === 'pending').length;
      if (deferred) console.warn(`[Enqueue] ${deferred} SMS rows remain queued for retry.`);
    });

    // ── Respond ─────────────────────────────────────────────────────────────
    return NextResponse.json({
      success:     true,
      broadcastId,
      enqueued,
      skipped,
      message:     `${enqueued} message${enqueued !== 1 ? 's' : ''} queued for delivery.`,
    });

  } catch (err: any) {
    console.error('[Enqueue] Unexpected error:', err);
    return NextResponse.json(
      { error: err.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
