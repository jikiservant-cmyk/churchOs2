'use server';

import { createAdminClient, createClient } from '@/lib/supabase/server';
import { headers } from 'next/headers';
import { canProvisionChurch, resolveLinkedChurchSlug } from '@/lib/provisioning-security';
import { checkRateLimit, getRateLimitIp } from '@/lib/security/rate-limit';
import { ensureChurchUsherPasskey } from '@/lib/usher-passkey';
import { hashChurchInviteCode } from '@/lib/invite-code';

export type ProvisionState = {
  error?: string;
  success?: boolean;
  tenantId?: string;
  slug?: string;
  appType?: 'church';
  /** Usher portal code for the new workspace. Absent when it could not be issued. */
  usherPasskey?: string;
  /**
   * Denomination name when the signup carried a join-link invite — the church
   * was born linked, and the confirmation screen names it. Purely cosmetic:
   * the link itself happens inside the provisioning RPC regardless.
   */
  joinedDenomination?: string;
};

export async function provisionTenant(prevState: ProvisionState, formData: FormData): Promise<ProvisionState> {
  const nameValue = formData.get('name');
  const slugValue = formData.get('slug');
  const inviteValue = formData.get('invite_code') ?? formData.get('inviteCode');
  if (typeof nameValue !== 'string' || typeof slugValue !== 'string' ||
      (inviteValue !== null && typeof inviteValue !== 'string')) {
    return { error: 'Invalid church setup details.' };
  }

  const name = nameValue.normalize('NFKC').trim();
  const rawSlug = slugValue.normalize('NFKC').toLowerCase().trim();
  const inviteCode = typeof inviteValue === 'string' ? inviteValue.trim() : '';
  const appType = 'church';

  // Bound invite input before using the Supabase RPC.
  if (inviteCode.length > 512) return { error: 'Invalid invitation code.' };

  // IP detection for scam prevention
  const headerList = await headers();
  const ip = getRateLimitIp(headerList);

  // 0. Robust Input Validation
  if (!name || name.length < 3 || name.length > 50) {
    return { error: 'Church name must be between 3 and 50 characters' };
  }

  // Regex for slug: lowercase letters, numbers, and single hyphens, no start/end hyphen
  const slugRegex = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  if (!rawSlug || !slugRegex.test(rawSlug) || rawSlug.length < 3 || rawSlug.length > 30) {
    return { error: 'Invalid workspace URL. Use lowercase letters, numbers and hyphens (e.g. grace-church)' };
  }

  // Simple Blacklist for slugs
  const blacklist = ['admin', 'portal', 'api', 'auth', 'signup', 'login', 'pastoros', 'root'];
  if (blacklist.includes(rawSlug)) {
    return { error: 'This workspace URL is reserved. Please choose another.' };
  }

  const supabase = await createClient();
  const adminSupabase = await createAdminClient();

  // 1. Get and Verify User
  const { data: { user }, error: userError } = await supabase.auth.getUser();

  if (userError || !user) {
    return { error: 'You must be logged in to provision a church.' };
  }

  // 1.1 Check if user already has an active church
  const { data: existingProfile, error: profileLookupError } = await adminSupabase
    .from('admin_profiles')
    .select('tenant_id, role, app_type')
    .eq('id', user.id)
    .maybeSingle();

  if (profileLookupError) {
    console.error('[Provisioning] Could not verify existing profile:', profileLookupError);
    return { error: 'Unable to verify your church account. Please try again.' };
  }

  if (existingProfile?.tenant_id) {
    // A linked profile is never eligible to create another church. First try the
    // privileged read; if it is unavailable or RLS silently returns no row, try
    // the authenticated user's own tenant-scoped policy before deciding where
    // to send them. This preserves the existing-workspace redirect without
    // widening access across tenants.
    const adminChurchLookup = await adminSupabase
      .schema('church')
      .from('churches')
      .select('slug')
      .eq('id', existingProfile.tenant_id)
      .maybeSingle();

    let userChurchLookup: { data: { slug?: string | null } | null; error: unknown | null } = {
      data: null,
      error: null,
    };
    if (!adminChurchLookup.data?.slug) {
      userChurchLookup = await supabase
        .schema('church')
        .from('churches')
        .select('slug')
        .eq('id', existingProfile.tenant_id)
        .maybeSingle();
    }

    const linkedChurch = resolveLinkedChurchSlug(adminChurchLookup, userChurchLookup);
    if (linkedChurch.status === 'found') {
      return {
        success: true,
        tenantId: existingProfile.tenant_id,
        slug: linkedChurch.slug,
        appType,
      };
    }

    if (linkedChurch.status === 'unavailable') {
      const summarizeError = (error: unknown) => {
        if (!error || typeof error !== 'object') return null;
        const value = error as { code?: unknown; message?: unknown };
        return {
          code: typeof value.code === 'string' ? value.code : undefined,
          message: typeof value.message === 'string' ? value.message : 'Unknown lookup error',
        };
      };
      console.error('[Provisioning] Could not verify the church for an existing tenant:', {
        privilegedLookup: summarizeError(adminChurchLookup.error),
        userScopedLookup: summarizeError(userChurchLookup.error),
      });
      return { error: 'Unable to verify your existing workspace. Please try again; if this continues, contact support.' };
    }

    // The profile is linked, but neither permitted lookup found a church row.
    // This may be a non-church workspace or a missing restored row. Never create
    // a second church or overwrite that existing tenant association.
    console.error('[Provisioning] Existing profile tenant has no visible church row:', {
      tenantId: existingProfile.tenant_id,
      appType: existingProfile.app_type ?? null,
    });
    return { error: 'Your account is already linked to a workspace that could not be found. Please contact support.' };
  }

  let currentStep = 'initializing';
  try {
    const sanitizedName = name;
    const sanitizedSlug = rawSlug;

    currentStep = 'provisioning-church';
    if (!canProvisionChurch(existingProfile)) {
      return { error: 'This account already belongs to a church or is not eligible to create one.' };
    }

    // 1.2 Additional database check: block repeat registrations from a saved IP
    // Moved before rate-limit so failed validations don't burn quota
    if (ip !== 'unknown' && ip !== '127.0.0.1' && ip !== '::1') {
      const { data: ipChurch } = await adminSupabase
        .schema('church')
        .from('churches')
        .select('id')
        .eq('ip_address', ip)
        .maybeSingle();

      if (ipChurch) {
        return { error: 'Only one church registration is allowed per network/location to prevent scams.' };
      }
    }

    // Tightened to 7/hr after launch success
    const accountLimit = await checkRateLimit({ namespace: 'church-provision-account', subject: user.id, limit: 7, windowSeconds: 60 * 60 });
    const ipLimit =
      ip === 'unknown'
        ? { allowed: true, retryAfterSeconds: 0 }
        : await checkRateLimit({ namespace: 'church-provision-ip', subject: ip, limit: 7, windowSeconds: 60 * 60 });
    if (ip === 'unknown' && process.env.NODE_ENV === 'production') {
      console.warn('[Provisioning] Registration IP unavailable - enforcing account limit only');
    }
    const deniedLimit = !accountLimit.allowed ? accountLimit : ipLimit;
    if (!accountLimit.allowed || !ipLimit.allowed) {
      return { error: deniedLimit.unavailable ? 'Registration protection is temporarily unavailable.' : 'Too many registration attempts. Please try again later.' };
    }

    // Keep all identity, invite, and tenant writes inside the verified atomic
    // RPC. Never fall back to service-role table inserts if the RPC fails.
    const { data: tenantId, error: provisionError } = await supabase.rpc('provision_church_v3', {
      p_user_id: user.id,
      p_name: sanitizedName,
      p_slug: sanitizedSlug,
      p_role: 'pastor',
      p_invite_code: inviteCode || null,
    });

    if (provisionError || !tenantId) {
      console.error('[Provisioning] Atomic church provisioning failed:', provisionError);
      const msg = (provisionError as any)?.message || '';
      // Surface safe known business errors so user knows what to fix
      if (/slug.*already taken/i.test(msg)) {
        return { error: `Workspace URL "${sanitizedSlug}" is already taken. Try ${sanitizedSlug}-1, ${sanitizedSlug}-2 or another name.` };
      }
      if (/invite/i.test(msg)) return { error: msg };
      if (/already belong|already exists/i.test(msg)) return { error: msg };
      if (/network\/location|per network/i.test(msg)) return { error: msg };
      if (msg && msg.length < 120) return { error: msg };
      return { error: 'Church setup could not be completed. Check the invite code or try again.' };
    }

    console.log('[Provisioning] Success!', { tenantId, slug: sanitizedSlug });

    // The usher portal is useless without a code, and `provision_church_v3` is a
    // database function this repository does not own — on a project where
    // migration 014 has not run, the column has no DEFAULT and the new row is
    // created with none. Issue the code here instead of relying on whichever
    // migrations happen to have been applied, so a church is usable the moment it
    // exists. A failure to write is never fatal to provisioning: the church is
    // created, and the attendance screen issues the code on first visit.
    let usherPasskey: string | undefined;
    try {
      const ensured = await ensureChurchUsherPasskey(await createAdminClient(), String(tenantId));
      if (ensured.status === 'generated' || ensured.status === 'present') {
        usherPasskey = ensured.passkey;
      } else {
        console.warn(`[Provisioning] usher passkey not issued for ${sanitizedSlug}: ${ensured.reason}`);
      }
    } catch (passkeyError) {
      console.warn('[Provisioning] usher passkey step failed:', passkeyError instanceof Error ? passkeyError.message : passkeyError);
    }

    // Best-effort cosmetic lookup: name the denomination for the success
    // screen when a join-link invite was attached. The link itself was already
    // applied atomically inside `provision_church_v3` — a failure here changes
    // nothing except the confirmation copy.
    let joinedDenomination: string | undefined;
    if (inviteCode) {
      try {
        const { data: inviteRow } = await adminSupabase
          .schema('church')
          .from('denomination_invites')
          .select('denomination_id')
          .eq('code_hash', hashChurchInviteCode(inviteCode))
          .eq('invite_type', 'church')
          .maybeSingle();
        if (inviteRow?.denomination_id) {
          const { data: denomRow } = await adminSupabase
            .schema('church')
            .from('denominations')
            .select('name')
            .eq('id', inviteRow.denomination_id)
            .maybeSingle();
          if (denomRow?.name) joinedDenomination = denomRow.name;
        }
      } catch (denomLookupError) {
        console.warn('[Provisioning] denomination name lookup failed (non-fatal):', denomLookupError);
      }
    }

    // We navigate on the client side to avoid Next.js action redirect issues
    return { 
      success: true, 
      tenantId, 
      slug: sanitizedSlug,
      appType,
      ...(usherPasskey ? { usherPasskey } : {}),
      ...(joinedDenomination ? { joinedDenomination } : {}),
    };

  } catch (err: any) {
    console.error(`[Provisioning] Error at step ${currentStep}:`, err);
    return { 
      error: err.message || 'Failed to setup church. Please try again or contact support.' 
    };
  }
}
