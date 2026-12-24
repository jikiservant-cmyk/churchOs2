import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';

// Invoke the real App Router POST handler in Next's request context. Supabase
// REST and the SMS Edge Function are HTTP stubs: no live tenant or SMS provider
// is touched, while the real auth, authorization, enqueue, paging, and dispatch
// code paths still run.
(globalThis as typeof globalThis & { AsyncLocalStorage?: typeof AsyncLocalStorage }).AsyncLocalStorage = AsyncLocalStorage;
const projectRequire = createRequire(new URL('../package.json', import.meta.url));
const { workAsyncStorage } = projectRequire('next/dist/server/app-render/work-async-storage.external');
const { workUnitAsyncStorage } = projectRequire('next/dist/server/app-render/work-unit-async-storage.external');

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHURCH_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACCESS_TOKEN = 'synthetic-broadcast-user-token';
const SERVICE_KEY = 'synthetic-broadcast-service-key';
const DISPATCH_SECRET = 'synthetic-broadcast-dispatch-secret';
const RECIPIENT_COUNT = 2_000;
const MEMBER_COUNT = RECIPIENT_COUNT - 1;
const CONVERT_ID = `00000000-0000-4000-8000-${String(RECIPIENT_COUNT).padStart(12, '0')}`;

test('SMS broadcast POST accepts members and converts using their actual schema, then dispatches all 2,000', async () => {
  const oldEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  const previousNodeAsyncStorage = (globalThis as typeof globalThis & { AsyncLocalStorage?: typeof AsyncLocalStorage }).AsyncLocalStorage;
  const members = new Map<string, { id: string; full_name: string; phone_number: string }>();
  for (let i = 1; i <= MEMBER_COUNT; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    members.set(id, {
      id,
      full_name: `Member ${i}`,
      phone_number: `+25677${String(i).padStart(7, '0')}`,
    });
  }
  // Match church.new_converts in supabase-schema.sql: no full_name or
  // phone_number columns exist on that table.
  const converts = new Map([[CONVERT_ID, {
    id: CONVERT_ID,
    name: 'Convert Person',
    contact: '+256770009999',
  }]]);

  let insertedRows: Array<Record<string, unknown>> = [];
  let returnedQueueIds: Array<{ id: string }> = [];
  let dispatched = 0;
  let completedAfterResponse: (() => Promise<void>) | undefined;
  let maxRecipientLookupSize = 0;
  let statusPageCount = 0;

  Object.assign(process.env, {
    NODE_ENV: 'test',
    NEXT_PUBLIC_SUPABASE_URL: 'https://supabase.test',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    CHURCH_DISPATCH_SECRET: DISPATCH_SECRET,
  });
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const requestHeaders = new Headers(init?.headers || (typeof input === 'object' && !(input instanceof URL) ? input.headers : undefined));
    const method = String(init?.method || 'GET').toUpperCase();

    if (url.host === 'supabase.test' && url.pathname === '/auth/v1/user') {
      assert.equal(requestHeaders.get('authorization'), `Bearer ${ACCESS_TOKEN}`);
      return json({
        id: USER_ID,
        aud: 'authenticated',
        role: 'authenticated',
        email: 'pastor@example.test',
        app_metadata: {},
        user_metadata: {},
        created_at: '2026-01-01T00:00:00.000Z',
      });
    }

    if (url.host === 'supabase.test' && url.pathname === '/rest/v1/admin_profiles') {
      assert.equal(requestHeaders.get('authorization'), `Bearer ${SERVICE_KEY}`);
      return json([{ id: USER_ID, tenant_id: CHURCH_ID, role: 'pastor' }]);
    }

    if (url.host === 'supabase.test' && url.pathname === '/rest/v1/churches') {
      assert.equal(requestHeaders.get('authorization'), `Bearer ${SERVICE_KEY}`);
      return json([{ id: CHURCH_ID, sender_id: null }]);
    }

    if (url.host === 'supabase.test' && ['/rest/v1/members', '/rest/v1/new_converts'].includes(url.pathname)) {
      assert.equal(requestHeaders.get('authorization'), `Bearer ${SERVICE_KEY}`);
      assert.equal(requestHeaders.get('accept-profile'), 'church');
      assert.equal(url.searchParams.get('church_id'), `eq.${CHURCH_ID}`);
      const filter = url.searchParams.get('id') ?? '';
      const ids = filter.startsWith('in.(') ? filter.slice(4, -1).split(',') : [];
      maxRecipientLookupSize = Math.max(maxRecipientLookupSize, ids.length);
      assert.ok(ids.length > 0 && ids.length <= 100, `recipient lookup chunk had ${ids.length} IDs`);
      if (url.pathname.endsWith('/new_converts')) {
        assert.equal(url.searchParams.get('select'), 'id,name,contact');
        return json(ids.flatMap((id) => {
          const convert = converts.get(id);
          return convert ? [convert] : [];
        }));
      }
      assert.equal(url.searchParams.get('select'), 'id,full_name,phone_number');
      return json(ids.flatMap((id) => {
        const member = members.get(id);
        return member ? [member] : [];
      }));
    }

    if (url.host === 'supabase.test' && url.pathname === '/rest/v1/sms_queue' && method === 'POST') {
      assert.equal(requestHeaders.get('authorization'), `Bearer ${SERVICE_KEY}`);
      assert.equal(requestHeaders.get('content-profile'), 'church');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Array<Record<string, unknown>> : [];
      assert.equal(body.length, RECIPIENT_COUNT, 'one atomic insert contains the complete recipient batch');
      assert.ok(body.every((row) => row.tenant_id === CHURCH_ID));
      assert.ok(body.every((row) => typeof row.idempotency_key === 'string' && String(row.idempotency_key).startsWith('bcast_')));
      insertedRows = body;
      returnedQueueIds = body.map((_, index) => ({ id: `f0000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}` }));
      // Simulate PostgREST's common 1,000-row return cap despite the full insert.
      return json(returnedQueueIds.slice(0, 1_000), 201);
    }

    if (url.host === 'supabase.test' && url.pathname === '/rest/v1/sms_queue' && method === 'GET') {
      assert.equal(requestHeaders.get('authorization'), `Bearer ${SERVICE_KEY}`);
      assert.equal(requestHeaders.get('accept-profile'), 'church');
      const batchFilter = url.searchParams.get('idempotency_key') ?? '';
      assert.match(batchFilter, /^like\.bcast_[0-9a-f-]+_%$/);
      const from = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 500);
      statusPageCount++;
      assert.ok(statusPageCount <= 5, 'queue ID pagination must terminate');
      return json(returnedQueueIds.slice(from, from + limit));
    }

    if (url.host === 'supabase.test' && url.pathname === '/functions/v1/church-najiki-dispatch' && method === 'POST') {
      assert.equal(requestHeaders.get('authorization'), `Bearer ${ACCESS_TOKEN}`);
      assert.equal(requestHeaders.get('apikey'), 'synthetic-anon-key');
      assert.equal(requestHeaders.get('x-dispatch-secret'), DISPATCH_SECRET);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { sms_id?: string } : {};
      assert.ok(body.sms_id);
      dispatched++;
      return json({ status: 'sent', smsId: body.sms_id });
    }

    throw new Error(`Unexpected stubbed request: ${method} ${url.host}${url.pathname}${url.search}`);
  };

  const session = {
    access_token: ACCESS_TOKEN,
    refresh_token: 'synthetic-refresh-token',
    token_type: 'bearer',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    expires_in: 3600,
    user: { id: USER_ID, email: 'pastor@example.test' },
  };
  const cookieValue = `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
  const cookieStore = {
    getAll: () => [{ name: 'sb-supabase-auth-token', value: cookieValue }],
    get: () => undefined,
    set: () => {},
  };
  const requestHeaders = new Headers({
    host: 'church.test',
    origin: 'https://church.test',
    'content-type': 'application/json',
    'x-forwarded-host': 'church.test',
    'x-forwarded-proto': 'https',
  });

  try {
    const { POST } = await import('../app/api/sms/enqueue/route.ts');
    const request = new Request('https://church.test/api/sms/enqueue', {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({
        churchId: CHURCH_ID,
        message: 'Hello {first_name}, this is your church.',
        audience: 'all',
        recipients: [...members.keys(), CONVERT_ID].map((id) => ({ id })),
      }),
    });

    const response = await workAsyncStorage.run(
      {
        route: '/api/sms/enqueue',
        forceStatic: false,
        dynamicShouldError: false,
        afterContext: { after: (task: () => Promise<void>) => { completedAfterResponse = task; } },
      },
      () => workUnitAsyncStorage.run(
        {
          type: 'request',
          phase: 'action',
          cookies: cookieStore,
          userspaceMutableCookies: cookieStore,
          mutableCookies: cookieStore,
          headers: requestHeaders,
        },
        () => POST(request),
      ),
    );

    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json() as { success: boolean; enqueued: number; broadcastId: string };
    assert.equal(result.success, true);
    assert.equal(result.enqueued, RECIPIENT_COUNT);
    assert.match(result.broadcastId, /^[0-9a-f-]{36}$/);
    assert.equal(insertedRows.length, RECIPIENT_COUNT);
    assert.equal(insertedRows.filter((row) => String(row.body).startsWith('Hello Member')).length, MEMBER_COUNT);
    assert.equal(insertedRows.filter((row) => String(row.body).startsWith('Hello Convert')).length, 1);
    assert.equal(maxRecipientLookupSize, 100, 'authorization lookups stay within safe URI-sized chunks');
    assert.equal(typeof completedAfterResponse, 'function', 'the production after-response dispatch was scheduled');

    await completedAfterResponse!();
    assert.equal(dispatched, RECIPIENT_COUNT, 'all durable queue IDs were passed to the one-row Edge dispatch contract');
    assert.equal(statusPageCount, 5, 'four 500-row pages plus the terminal empty page recover all IDs despite the simulated 1,000-row REST cap');
  } finally {
    globalThis.fetch = originalFetch;
    const environment = process.env as Record<string, string | undefined>;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete environment[key];
      else environment[key] = value;
    }
    (globalThis as typeof globalThis & { AsyncLocalStorage?: typeof AsyncLocalStorage }).AsyncLocalStorage = previousNodeAsyncStorage;
  }
});
