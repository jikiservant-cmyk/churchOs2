import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';

// Exercise the actual login Server Action and its real Supabase clients against
// a deterministic HTTP fake. No production auth service or database is called.
(globalThis as typeof globalThis & { AsyncLocalStorage?: typeof AsyncLocalStorage }).AsyncLocalStorage = AsyncLocalStorage;
const projectRequire = createRequire(new URL('../package.json', import.meta.url));
const { workAsyncStorage } = projectRequire('next/dist/server/app-render/work-async-storage.external');
const { workUnitAsyncStorage } = projectRequire('next/dist/server/app-render/work-unit-async-storage.external');

const USER_ID = 'de29610c-5e3f-4a81-bd5e-c290fda41de8';
const CHURCH_ID = '661b25c2-b0e0-45ff-b1b6-1012ce406718';
const ACCESS_TOKEN = 'synthetic-login-access-token';
const SERVICE_KEY = 'synthetic-login-service-key';
const ENV_KEYS = ['NODE_ENV', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'] as const;
const savedEnv: Record<string, string | undefined> = {};
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  const environment = process.env as Record<string, string | undefined>;
  for (const key of ENV_KEYS) {
    savedEnv[key] = environment[key];
    delete environment[key];
  }
  originalFetch = globalThis.fetch;
  Object.assign(environment, {
    NODE_ENV: 'test',
    NEXT_PUBLIC_SUPABASE_URL: 'https://login-project.test',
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

function inLoginRequest<T>(callback: () => Promise<T>): Promise<T> {
  const cookies = new Map<string, string>();
  const cookieStore = {
    getAll: () => Array.from(cookies, ([name, value]) => ({ name, value })),
    get: (name: string) => {
      const value = cookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (name: string, value: string) => cookies.set(name, value),
  };
  const requestHeaders = new Headers({ 'x-forwarded-for': '203.0.113.41' });

  return workAsyncStorage.run(
    { route: '/login', forceStatic: false, dynamicShouldError: false },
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

async function invokeLogin(options: { userChurchRow: boolean }) {
  const churchReads: Array<{ auth: string; schema: string | null }> = [];
  const rpcCalls: string[] = [];
  const json = (body: unknown, status = 200) => Response.json(body, { status });

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const requestHeaders = new Headers(
      init?.headers || (typeof input === 'object' && !(input instanceof URL) ? input.headers : undefined),
    );
    const authorization = requestHeaders.get('authorization') ?? '';

    if (url.host === 'login-project.test' && url.pathname === '/auth/v1/token') {
      assert.equal(url.searchParams.get('grant_type'), 'password');
      return json({
        access_token: ACCESS_TOKEN,
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'synthetic-refresh-token',
        user: {
          id: USER_ID,
          aud: 'authenticated',
          role: 'authenticated',
          email: 'c3kazoofficial@gmail.com',
          app_metadata: {},
          user_metadata: {},
          created_at: '2026-01-01T00:00:00.000Z',
        },
      });
    }

    if (url.host === 'login-project.test' && url.pathname === '/rest/v1/rpc/my_login_context') {
      assert.equal(authorization, `Bearer ${ACCESS_TOKEN}`);
      rpcCalls.push(url.pathname);
      return json({ code: 'PGRST202', message: 'my_login_context is not installed' }, 404);
    }

    if (url.host === 'login-project.test' && url.pathname === '/rest/v1/admin_profiles') {
      assert.equal(authorization, `Bearer ${SERVICE_KEY}`);
      return json([{ tenant_id: CHURCH_ID, role: 'pastor' }]);
    }

    if (url.host === 'login-project.test' && url.pathname === '/rest/v1/denomination_admins') {
      assert.equal(authorization, `Bearer ${SERVICE_KEY}`);
      return json([]);
    }

    if (url.host === 'login-project.test' && url.pathname === '/rest/v1/churches') {
      const profile = requestHeaders.get('accept-profile');
      churchReads.push({ auth: authorization, schema: profile });
      assert.equal(profile, 'church');
      if (authorization === `Bearer ${SERVICE_KEY}`) return json([]);
      if (authorization === `Bearer ${ACCESS_TOKEN}` && options.userChurchRow) {
        return json([{ id: CHURCH_ID, slug: 'c3kazo', activation_status: 'active', activation_paid_at: '2026-01-01T00:00:00Z' }]);
      }
      if (authorization === `Bearer ${ACCESS_TOKEN}`) return json([]);
      throw new Error(`Unexpected church lookup authorization: ${authorization}`);
    }

    if (url.host === 'login-project.test' && url.pathname.includes('/rpc/provision_church_v3')) {
      rpcCalls.push(url.pathname);
      return json({ error: 'Login must never invoke church provisioning.' }, 500);
    }

    throw new Error(`Unexpected synthetic Supabase request: ${url.host}${url.pathname}${url.search}`);
  };

  const formData = new FormData();
  formData.set('email', 'c3kazoofficial@gmail.com');
  formData.set('password', 'synthetic-password');
  const { login } = await import('../lib/auth-actions.ts');
  const result = await inLoginRequest(() => login({}, formData));
  return { result, churchReads, rpcCalls };
}

describe('login action → linked church destination', () => {
  it('routes a pastor to the existing church when the privileged slug lookup returns no row', async () => {
    const { result, churchReads, rpcCalls } = await invokeLogin({ userChurchRow: true });

    assert.deepEqual(result, { success: true, redirectTo: '/c3kazo/admin' });
    assert.deepEqual(churchReads.map((read) => read.auth), [`Bearer ${SERVICE_KEY}`, `Bearer ${ACCESS_TOKEN}`]);
    assert.ok(rpcCalls.includes('/rest/v1/rpc/my_login_context'));
    assert.ok(!rpcCalls.some((call) => call.includes('provision_church_v3')));
  });

  it('returns a verification error rather than the provisioning page when neither lookup finds the linked church', async () => {
    const { result, churchReads, rpcCalls } = await invokeLogin({ userChurchRow: false });

    assert.deepEqual(result, {
      error: 'We could not verify your existing church workspace. Please try again; if this continues, contact support. Do not create another church.',
    });
    assert.deepEqual(churchReads.map((read) => read.auth), [`Bearer ${SERVICE_KEY}`, `Bearer ${ACCESS_TOKEN}`]);
    assert.ok(!('redirectTo' in result && result.redirectTo === '/signup/provision'));
    assert.ok(!rpcCalls.some((call) => call.includes('provision_church_v3')));
  });
});
