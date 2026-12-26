import { createClient, createAdminClient, isServiceRoleConfigured } from '@/lib/supabase/server';
import {
  History,
  AlertCircle,
} from 'lucide-react';
import BroadcastComposer from '@/components/BroadcastComposer';
import { getChurchBySlug } from '@/lib/db';
import { readWalletWithColumnFallback, walletDerivedBalanceUgx, walletSmsRate } from '@/lib/wallet-read';
import { fetchAllSupabasePages } from '@/lib/supabase/fetch-all-pages';
import BroadcastHistory from '@/components/BroadcastHistory';
import SMSWalletWidget from '@/components/SMSWalletWidget';
import {
  broadcastIdFromIdempotencyKey,
  buildBroadcastHistory,
  type BroadcastQueueHistoryRow,
  type BroadcastLogHistoryRow,
} from '@/lib/broadcast-history';

export const dynamic = 'force-dynamic';

export default async function MessagesPage(props: {
  params: Promise<{ church_slug: string }>;
}) {
  const resolvedParams = await props.params;
  const supabase = await createClient();

  let churchObj = await getChurchBySlug(resolvedParams.church_slug);

  // If slug lookup failed, try to resolve by the logged-in user's profile
  if (!churchObj) {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (user) {
      const { data: profile } = await supabase
        .from("admin_profiles")
        .select("tenant_id")
        .eq("id", user.id)
        .maybeSingle();

      if (profile?.tenant_id) {
        // Named columns, not `*`. This runs on the caller's own PostgREST connection,
        // and `migrations/022_hide_church_credential_columns.sql` gives that role
        // SELECT on columns rather than on the table: the usher passkey and its hash are
        // deliberately unreadable here, so `select("*")` would raise 42501 instead of
        // quietly over-fetching a credential this page never uses. These are the five
        // fields read below.
        const { data: profileChurch } = await supabase
          .schema("church")
          .from("churches")
          .select("id, name, slug, theme_color, logo_url")
          .eq("id", profile.tenant_id)
          .maybeSingle();

        if (profileChurch) {
          churchObj = {
            id: profileChurch.id,
            name: profileChurch.name,
            slug: profileChurch.slug,
            themeColor: profileChurch.theme_color || "bg-blue-600",
            logoUrl:
              profileChurch.logo_url ||
              `https://picsum.photos/seed/${profileChurch.slug}/200/200`,
          };
        }
      }
    }
  }

  const church = churchObj || {
    id: "placeholder",
    name: resolvedParams.church_slug,
    slug: resolvedParams.church_slug,
    themeColor: "bg-slate-900",
    logoUrl: `https://picsum.photos/seed/${resolvedParams.church_slug}/200/200`,
  };

  let members: any = [];
  let balanceData: any = null;

  const isPlaceholder =
    !churchObj || church.id === "placeholder" || church.id === "unknown";

  if (church && !isPlaceholder) {
    // Wallet balance is the source of truth for SMS count: public.wallets
    // (credited by the webhook's process_topup_webhook RPC).
    // Service-role read first so a stale JWT / RLS lag cannot zero it; an
    // RLS-scoped read as fallback so a missing SUPABASE_SERVICE_ROLE_KEY
    // degrades to "own tenant only" instead of silently rendering 0 — that
    // silent 0 is what made a healthy wallet look empty.
    try {
      const serviceRoleConfigured = isServiceRoleConfigured();
      const adminSupabase = await createAdminClient();
      const { data: { user: walletUser } } = await supabase.auth.getUser();
      let authorized = true;
      if (serviceRoleConfigured && walletUser) {
        const { data: walletProfile, error: walletProfileError } = await adminSupabase
          .from('admin_profiles')
          .select('tenant_id, role')
          .eq('id', walletUser.id)
          .maybeSingle();
        if (walletProfileError) {
          console.warn('[MessagesPage] Admin profile lookup failed; using the RLS-scoped wallet read instead:', walletProfileError.message);
        } else if (walletProfile?.tenant_id && walletProfile.tenant_id !== church.id) {
          authorized = false;
        }
      }
      if (!authorized) {
        console.warn('[MessagesPage] Wallet access denied for tenant mismatch');
      } else {
        // Church policy is `tenant_id = church.my_tenant_id()`, so the RLS client
        // can only ever return the signed-in user's own wallet — that makes it a
        // safe fallback when the service-role read is unavailable.
        const readers = [
          { label: 'service-role', ready: serviceRoleConfigured, client: adminSupabase },
          { label: 'RLS', ready: true, client: supabase },
        ];
        for (const reader of readers) {
          if (!reader.ready) {
            console.warn('[MessagesPage] SUPABASE_SERVICE_ROLE_KEY is not set; reading the wallet through RLS');
            continue;
          }
          // A dynamic `select(columns)` string defeats supabase-js's projection
          // typing, so the row is normalised here rather than in the helper.
          const client = reader.client;
          const result = await readWalletWithColumnFallback(async (columns) => {
            const { data, error } = await client.from('wallets').select(columns).eq('tenant_id', church.id).maybeSingle();
            return {
              data: (data ?? null) as unknown as { balance?: number | string | null; sms_rate?: number | null; tenant_id?: string | null } | null,
              error: (error ?? null) as unknown as { code?: string; message?: string } | null,
            };
          });
          if (result.wallet) {
            balanceData = result.wallet;
            if (result.degraded) {
              console.warn(`[MessagesPage] public.wallets has no sms_rate column (${reader.label}); using the default rate`);
            }
            break;
          }
          if (result.error) {
            console.warn(`[MessagesPage] Wallet fetch via ${reader.label} failed:`, result.error.code ?? '', result.error.message ?? '');
          } else {
            console.warn(`[MessagesPage] No public.wallets row for tenant ${church.id} via ${reader.label}`);
          }
        }
        if (!balanceData) {
          // Both read paths came back empty without erroring. That is what RLS
          // enabled with no policy looks like, and it is indistinguishable from an
          // unprovisioned wallet at this layer — so name both, in the log the
          // operator can actually search, rather than letting the UI guess zero.
          console.error(
            `[MessagesPage] public.wallets returned no row for tenant ${church.id} via BOTH service-role and RLS. `
            + 'Either this church has no wallet row (provisioning gap) or RLS is enabled without a policy for '
            + 'these roles (apply migrations/016_rls_policy_repair.sql). Balance is shown as unavailable, not 0.',
          );
        }
      }
    } catch (e: any) {
      console.warn('[MessagesPage] Wallet admin fetch threw:', e?.message ?? e);
      // Fallback to RLS path so page never hard-crashes
      try {
        const { data: balance } = await supabase
          .from('wallets')
          .select('balance, sms_rate, tenant_id')
          .eq('tenant_id', church.id)
          .maybeSingle();
        balanceData = balance;
      } catch (fallbackError: any) {
        console.warn('[MessagesPage] Wallet RLS fallback threw:', fallbackError?.message ?? fallbackError);
      }
    }

    // 2. Fetch the full member audience in stable 1,000-row pages. PostgREST
    // caps each response at 1,000 rows by default; a single un-ranged select
    // silently hid every member after that from the individual recipient search.
    const { data: memberData, error: memberError } = await fetchAllSupabasePages(
      (from, to) => supabase
        .schema("church")
        .from("members")
        .select("*")
        .eq("church_id", church.id)
        .not("phone_number", "is", null)
        .order("id", { ascending: true })
        .range(from, to),
    );

    if (memberError) {
      const error = memberError as { message?: string; details?: string; hint?: string };
      console.error(
        "[MessagesPage] Member fetch error details:",
        error.message,
        error.details,
        error.hint,
      );
    }

    // 3. Fetch new converts with the same pagination; they share the selector.
    const { data: newConvertsData, error: convertsError } = await fetchAllSupabasePages(
      (from, to) => supabase
        .schema("church")
        .from("new_converts")
        .select("*")
        .eq("church_id", church.id)
        .not("contact", "is", null)
        .order("id", { ascending: true })
        .range(from, to),
    );

    if (convertsError) {
      const error = convertsError as { message?: string; details?: string; hint?: string };
      console.error(
        "[MessagesPage] New converts fetch error details:",
        error.message,
        error.details,
        error.hint,
      );
    }

    // Unify them into a generic Recipient array
    const realMembers = (memberData || []).map((m) => ({
      id: m.id,
      full_name: m.full_name,
      phone_number: m.phone_number,
      source: "member" as const,
      gender: m.gender,
      is_youth: m.is_youth,
    }));

    const newConverts = (newConvertsData || []).map((nc) => ({
      id: nc.id,
      full_name: nc.name,
      phone_number: nc.contact, // map contact to phone_number
      source: "new_convert" as const,
    }));

    members = [...realMembers, ...newConverts];
  }

  const validMembersCount = members?.length || 0;
  // wallets.balance is bigint → Supabase may return a string; a missing sms_rate
  // column (older deployments) falls back to the default rate, never to a blank.
  const balanceUgx = walletDerivedBalanceUgx(balanceData);
  const smsRate = walletSmsRate(balanceData);
  const remainingSMS = Math.floor(balanceUgx / smsRate);
  const leftoverUGX = balanceUgx % smsRate;

  // The queue is authoritative for current broadcasts: one row per recipient,
  // with the batch UUID embedded in each idempotency key. Probe a bounded set of
  // recent keys, then fetch every row for each selected batch so large broadcasts
  // are counted completely rather than being cut off by a PostgREST row limit.
  const queueHistoryRows: BroadcastQueueHistoryRow[] = [];
  const loadedQueueBatchIds = new Set<string>();
  let smsLogs: BroadcastLogHistoryRow[] = [];
  if (!isPlaceholder) {
    const { data: candidates, error: candidateError } = await supabase
      .schema('church')
      .from('sms_queue')
      .select('idempotency_key')
      .eq('tenant_id', church.id)
      .like('idempotency_key', 'bcast_%')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1000);

    if (candidateError) {
      console.warn('[MessagesPage] Could not load recent broadcast queue keys:', candidateError.message);
    } else {
      const batchIds: string[] = [];
      const seenBatchIds = new Set<string>();
      for (const candidate of candidates ?? []) {
        const batchId = broadcastIdFromIdempotencyKey(candidate.idempotency_key);
        if (batchId && !seenBatchIds.has(batchId)) {
          seenBatchIds.add(batchId);
          batchIds.push(batchId);
          if (batchIds.length >= 20) break;
        }
      }

      const batchResults = await Promise.all(batchIds.map(async (batchId) => {
        const result = await fetchAllSupabasePages<BroadcastQueueHistoryRow>(
          (from, to) => supabase
            .schema('church')
            .from('sms_queue')
            .select('idempotency_key, body, status, created_at')
            .eq('tenant_id', church.id)
            .like('idempotency_key', `bcast_${batchId}_%`)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to),
        );
        return { batchId, ...result };
      }));

      for (const result of batchResults) {
        if (result.error) {
          console.warn(`[MessagesPage] Could not load queue rows for broadcast ${result.batchId}:`, result.error);
          continue;
        }
        loadedQueueBatchIds.add(result.batchId);
        queueHistoryRows.push(...(result.data ?? []));
      }
    }

    const { data: logRows, error: logError } = await supabase
      .schema('church')
      .from('sms_logs')
      .select('idempotency_key, created_at, body, status')
      .eq('tenant_id', church.id)
      .order('created_at', { ascending: false })
      .limit(200);
    if (logError) {
      console.warn('[MessagesPage] Could not load legacy SMS log history:', logError.message);
    } else {
      smsLogs = (logRows ?? []) as BroadcastLogHistoryRow[];
    }
  }

  const broadcastDates = buildBroadcastHistory(queueHistoryRows, smsLogs, loadedQueueBatchIds);

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1
            style={{ fontFamily: "'Playfair Display', serif" }}
            className="text-3xl font-bold text-[#1E1208]"
          >
            Broadcast SMS
          </h1>
          <p className="text-[13px] text-[#9A7E65] mt-1.5 font-medium">
            Send messages to your congregation instantly.
          </p>
        </div>

        {/* SMS Wallet Widget */}
        <SMSWalletWidget 
          remainingSMS={remainingSMS}
          balanceUgx={balanceUgx}
          leftoverUGX={leftoverUGX}
          churchId={church.id}
          walletUnavailable={!balanceData}
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Composer (Left Column) */}
        <div className="lg:col-span-2 space-y-6">
          {church && !isPlaceholder ? (
            <BroadcastComposer members={members || []} churchId={church.id} />
          ) : (
            <div className="bg-[#F0E6D3] rounded-2xl border border-dashed border-[#B5622A]/30 p-12 text-center">
              <div className="w-16 h-16 bg-[#B5622A]/10 rounded-full flex items-center justify-center mx-auto mb-4">
                <AlertCircle className="w-8 h-8 text-[#B5622A]" />
              </div>
              <h3
                style={{ fontFamily: "'Playfair Display', serif" }}
                className="text-xl font-bold text-[#1E1208] mb-2"
              >
                Church Connection Required
              </h3>
              <p className="text-[#9A7E65] text-sm max-w-sm mx-auto mb-6">
                We couldn&apos;t securely verify which church you are sending
                for. Please try refreshing or visiting your church&apos;s direct
                admin portal.
              </p>
              <a
                href="."
                className="inline-block px-6 py-2 bg-[#2B1A0E] text-[#F5E6CE] text-xs font-bold rounded-lg uppercase tracking-widest hover:bg-[#3D2614] transition-all"
              >
                Refresh Dashboard
              </a>
            </div>
          )}
        </div>

        {/* History (Right Column) */}
        <div className="bg-[#F0E6D3] rounded-2xl shadow-sm border border-[rgba(90,55,20,0.13)] p-6 h-fit max-h-[600px] overflow-auto flex flex-col">
          <h2
            style={{ fontFamily: "'Playfair Display', serif" }}
            className="text-lg font-bold text-[#1E1208] mb-6 flex items-center gap-2 sticky top-0 bg-[#F0E6D3] z-10 pb-2 border-b border-[rgba(90,55,20,0.05)]"
          >
            <History className="w-5 h-5 text-[#B5622A]" />
            Recent Broadcasts
          </h2>

          <BroadcastHistory broadcastDates={broadcastDates} />
        </div>
      </div>
    </div>
  );
}
