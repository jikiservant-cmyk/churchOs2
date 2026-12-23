'use server';

import { createClient, createAdminClient } from '@/lib/supabase/server';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { checkRateLimit, getRateLimitIp } from '@/lib/security/rate-limit';
import { validateSignupCredentials } from '@/lib/signup-security';
import { resolveLoginDestination } from '@/lib/auth-destination';

export type AuthState = {
  error?: string;
  message?: string;
  success?: boolean;
  redirectTo?: string;
};

export async function login(prevState: AuthState, formData: FormData): Promise<AuthState> {
  const email = (formData.get('email') as string || '').trim();
  const password = formData.get('password') as string;

  if (!email || !password) {
    return { error: 'Email and password are required' };
  }

  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    return { error: 'Supabase not configured' };
  }

  try {
    const supabase = await createClient();
    
    // 1. Sign in with Supabase Auth
    const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (authError || !authData.user) {
      return { error: authError?.message || 'Login failed' };
    }

    // Invite redemption and one-click church joins are safe, narrowly-scoped
    // post-login destinations. Do not accept arbitrary return URLs from the
    // browser.
    const returnTo = String(formData.get('returnTo') || '').trim();
    if (/^\/(?:overseer\/invite|join)\/[A-Za-z0-9_-]{1,128}$/.test(returnTo)) {
      return { success: true, redirectTo: returnTo };
    }

    // Use the same verified routing decision as the login pages. In particular,
    // an existing tenant link whose church slug cannot be read is an unavailable
    // workspace, not a new-church provisioning case.
    const destination = await resolveLoginDestination({
      userClient: supabase,
      adminClient: await createAdminClient(),
      userId: authData.user.id,
      surface: 'Login action',
      allowProvisioningRedirect: true,
    });

    if (destination.href) {
      return { success: true, redirectTo: destination.href };
    }
    if (destination.accessDenied) {
      await supabase.auth.signOut();
      return { error: 'Access denied: this account does not have access to a church admin workspace.' };
    }
    if (destination.needsProvisioning) {
      return { success: true, redirectTo: '/signup/provision' };
    }

    return {
      error: 'We could not verify your existing church workspace. Please try again; if this continues, contact support. Do not create another church.',
    };
  } catch (err: any) {
    if (err?.message === 'NEXT_REDIRECT' || err?.__next_redirect || err?.digest?.startsWith?.('NEXT_REDIRECT')) throw err;
    console.error('[Auth] Login exception:', err);
    return { error: err?.message || 'An unexpected error occurred during login.' };
  }
}

export async function signup(prevState: AuthState, formData: FormData): Promise<AuthState> {
  // Consent gate: no account is created unless the applicant explicitly ticked
  // the Terms & Conditions / Privacy Policy box. Enforced server-side so a
  // crafted request cannot bypass the browser's `required` checkbox — the
  // messaging prohibitions in the Terms are part of the platform's abuse controls.
  if (formData.get('accept_terms') !== 'on') {
    return { error: 'Please tick the box to accept the Terms & Conditions and Privacy Policy.' };
  }

  const credentials = validateSignupCredentials(formData.get('email'), formData.get('password'));
  if (!credentials.ok) {
    return {
      error: credentials.reason === 'email'
        ? 'Enter a valid email address.'
        : 'Password must be at least 8 characters and no more than 72 UTF-8 bytes.',
    };
  }

  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    return { error: 'Auth service not configured properly.' };
  }

  const requestHeaders = await headers();
  const clientIp = getRateLimitIp(requestHeaders);

  // Always enforce email-based rate limiting; IP limiting is best-effort.
  // When IP cannot be determined (e.g. missing proxy headers) we still allow
  // signup rather than hard-failing — email limit prevents abuse.
  const emailLimit = await checkRateLimit({
    namespace: 'signup-email', subject: credentials.email, limit: 3, windowSeconds: 60 * 60,
  });
  const ipLimit =
    clientIp === 'unknown'
      ? { allowed: true, retryAfterSeconds: 0 }
      : await checkRateLimit({
          namespace: 'signup-ip', subject: clientIp, limit: 10, windowSeconds: 60 * 60,
        });
  if (clientIp === 'unknown' && process.env.NODE_ENV === 'production') {
    console.warn('[Auth] Signup IP unavailable - enforcing email rate limit only');
  }
  const deniedLimit = !emailLimit.allowed ? emailLimit : ipLimit;
  if (!emailLimit.allowed || !ipLimit.allowed) {
    return {
      error: deniedLimit.unavailable
        ? 'Signup protection is temporarily unavailable. Please try again later.'
        : 'Too many signup attempts. Please wait before trying again.',
    };
  }

  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signUp({
      email: credentials.email,
      password: credentials.password,
    });

    // Use the same response for an existing email and a newly registered
    // account awaiting confirmation, avoiding a signup email-enumeration oracle.
    if (error) {
      if (/already registered|already exists|user exists/i.test(error.message)) {
        return {
          success: true,
          message: 'If an account can be created for that email, confirmation instructions will be sent.',
        };
      }
      console.warn('[Auth] Signup provider rejected request:', error.status ?? 'unknown status');
      return { error: 'Could not create the account. Check the details or try again later.' };
    }

    if (!data.user) {
      return {
        success: true,
        message: 'If an account can be created for that email, confirmation instructions will be sent.',
      };
    }

    // Supabase may require email confirmation, in which case signUp returns no
    // session. Do not send unauthenticated users to church provisioning.
    if (!data.session) {
      return {
        success: true,
        message: 'Check your email for confirmation instructions. After confirming, sign in to finish setup.',
      };
    }

    return { success: true, redirectTo: '/signup/provision' };
  } catch (err: any) {
    if (err?.message === 'NEXT_REDIRECT' || err?.__next_redirect || err?.digest?.startsWith?.('NEXT_REDIRECT')) throw err;
    console.error('[Auth] Signup exception:', err instanceof Error ? err.name : 'unknown error');
    return { error: 'Could not create the account. Please try again later.' };
  }
}

export async function logout(formData: FormData) {
  if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    const supabase = await createClient();
    await supabase.auth.signOut();
  }
  
  redirect(`/`);
}
