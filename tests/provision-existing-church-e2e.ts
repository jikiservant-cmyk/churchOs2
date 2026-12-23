import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';

// Run the real Server Action inside Next's request stores. Supabase remains an
// HTTP mock so these tests exercise the production action path without touching
// any real account or database rows.
(globalThis as typeof globalThis & { AsyncLocalStorage?: typeof AsyncLocalStorage }).AsyncLocalStorage = AsyncLocalStorage;
const projectRequire = createRequire(new URL('../package.json', import.meta.url));
const { workAsyncStorage } = projectRequire('next/dist/server/app-render/work-async-storage.external');
const { workUnitAsyncStorage } = projectRequire('next/dist/server/app-render/work-unit-async-storage.external');

const USER_ID = 'de29610c-5e3f-4a81-bd5e-c290fda41de8';
const CHURCH_ID = '661b25c2-b0e0-45ff-b1b6-1012ce406718';
const ACCESS_TOKEN = 'synthetic-user-token';
const SERVICE_KEY = 'synthetic-service-role-key';
const ENV_KEYS = [
  'NODE_ENV',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
] as const;

const savedEnv: Record<string, string | undefined> = {};
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  const environment = process.env as Record<string, string | undefined>;
  for (const key of ENV_KEYS) {
    savedEnv[key] = environment[key];
    delete environment[key];
  }
  originalFetch = globalThis.fetch;
  Object.assign(process.env as Record<string, string | undefined>, {
    NODE_ENV: 'test',
    NEXT_PUBLIC_SUPABASE_URL: 'https://backup-project.test',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  const environment = process.env as Record<string, string | undefined>;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete environment[key];
    else environment[key] = savedEnv[key];
  }
});

function inRequestContext<T>(callback: () => Promise<T>): Promise<T> {
  const session = {
    access_token: ACCESS_TOKEN,
    refresh_token: 'synthetic-refresh-token',
    token_type: 'bearer',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    expires_in: 3600,
    user: { id: USER_ID, email: 'c3kazoofficial@gmail.com' },
  };
  const cookieValue = `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
  const cookieStore = {
    getAll: () => [{ name: 'sb-backup-project-auth-token', value: cookieValue }],
    get: () => undefined,
    set: () => {},
  };
  const requestHeaders = new Headers({ 'x-forwarded-for': '203.0.113.40' });

  return workAsyncStorage.run(
    { route: '/signup/provision', forceStatic: false, dynamicShouldError: false },
    () => workUnitAsyncStorage.run(
      {
        type: 'request',
        phase: 'render',
        cookies: cookieStore,
        userspaceMutableCookies: cookieStore,
        mutableCookies: cookieStore,
        headers: requestHeaders,
      },
      callback,
    ),
  );
}

async function invokeProvisionAction(
  adminChurchResponse: () => Response,
  userChurchResponse: () => Response = () => Response.json([{ slug: 'c3kazo' }]),
) {
  const churchReadAuthorizations: string[] = [];
  const rpcCalls: string[] = [];

  const json = (body: unknown, status = 200) => Response.json(body, { status });
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const headers = new Headers(init?.headers || (typeof input === 'object' && !(input instanceof URL) ? input.headers : undefined));

    if (url.host === 'backup-project.test' && url.pathname === '/auth/v1/user') {
      assert.equal(headers.get('authorization'), `Bearer ${ACCESS_TOKEN}`);
      return json({
        id: USER_ID,
        aud: 'authenticated',
        role: 'authenticated',
        email: 'c3kazoofficial@gmail.com',
        app_metadata: {},
        user_metadata: {},
        created_at: '2026-01-01T00:00:00.000Z',
      });
    }

    if (url.host === 'backup-project.test' && url.pathname === '/rest/v1/admin_profiles') {
      assert.equal(headers.get('authorization'), `Bearer ${SERVICE_KEY}`);
      return json([{ tenant_id: CHURCH_ID, role: 'pastor', app_type: 'church' }]);
    }

    if (url.host === 'backup-project.test' && url.pathname === '/rest/v1/churches') {
      const authorization = headers.get('authorization') ?? '';
      churchReadAuthorizations.push(authorization);
      if (authorization === `Bearer ${SERVICE_KEY}`) return adminChurchResponse();
      if (authorization === `Bearer ${ACCESS_TOKEN}`) return userChurchResponse();
      throw new Error(`Unexpected church lookup authorization: ${authorization}`);
    }

    if (url.host === 'backup-project.test' && url.pathname === '/rest/v1/rpc/provision_church_v3') {
      rpcCalls.push(url.pathname);
      return json({ error: 'Provisioning must not run for an existing church.' }, 500);
    }

    throw new Error(`Unexpected synthetic request: ${url.host}${url.pathname}${url.search}`);
  };

  const formData = new FormData();
  formData.set('name', 'c3kazo');
  formData.set('slug', 'c3kazo');

  const { provisionTenant } = await import('../lib/provision-actions.ts');
  const result = await inRequestContext(() => provisionTenant({}, formData));
  return { result, churchReadAuthorizations, rpcCalls };
}

describe('existing church sign-in → provision-page recovery', () => {
  it('redirects the existing pastor when the privileged read silently returns no church row', async () => {
    const { result, churchReadAuthorizations, rpcCalls } = await invokeProvisionAction(() => Response.json([]));

    assert.deepEqual(result, {
      success: true,
      tenantId: CHURCH_ID,
      slug: 'c3kazo',
      appType: 'church',
    });
    assert.deepEqual(churchReadAuthorizations, [`Bearer ${SERVICE_KEY}`, `Bearer ${ACCESS_TOKEN}`]);
    assert.deepEqual(rpcCalls, [], 'must not try creating a second church');
  });

  it('recovers when the privileged read errors but the caller-scoped RLS read succeeds', async () => {
    const { result, churchReadAuthorizations, rpcCalls } = await invokeProvisionAction(() =>
      Response.json({ message: 'privileged lookup unavailable' }, { status: 403 }),
    );

    assert.deepEqual(result, {
      success: true,
      tenantId: CHURCH_ID,
      slug: 'c3kazo',
      appType: 'church',
    });
    assert.deepEqual(churchReadAuthorizations, [`Bearer ${SERVICE_KEY}`, `Bearer ${ACCESS_TOKEN}`]);
    assert.deepEqual(rpcCalls, [], 'must not try creating a second church');
  });

  it('fails closed if neither lookup can verify the linked church', async () => {
    const { result, churchReadAuthorizations, rpcCalls } = await invokeProvisionAction(
      () => Response.json([]),
      () => Response.json([]),
    );

    assert.deepEqual(result, {
      error: 'Your account is already linked to a workspace that could not be found. Please contact support.',
    });
    assert.equal(churchReadAuthorizations.length, 2);
    assert.deepEqual(rpcCalls, [], 'must not create a new church when a tenant link exists');
  });
});
