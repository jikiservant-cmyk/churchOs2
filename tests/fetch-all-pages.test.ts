import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchAllSupabasePages } from '../lib/supabase/fetch-all-pages.ts';

describe('fetchAllSupabasePages', () => {
  it('continues through full pages and returns rows after the first 1,000', async () => {
    const rows = Array.from({ length: 2_501 }, (_, id) => ({ id }));
    const requestedRanges: Array<[number, number]> = [];

    const result = await fetchAllSupabasePages(async (from, to) => {
      requestedRanges.push([from, to]);
      return { data: rows.slice(from, to + 1), error: null };
    }, 1_000);

    assert.deepEqual(requestedRanges, [[0, 999], [1_000, 1_999], [2_000, 2_999]]);
    assert.equal(result.error, null);
    assert.equal(result.data?.length, 2_501);
    assert.equal(result.data?.[2_500].id, 2_500);
  });

  it('does not make an unnecessary second request for a short first page', async () => {
    let calls = 0;
    const result = await fetchAllSupabasePages(async () => {
      calls += 1;
      return { data: [{ id: 'only-row' }], error: null };
    }, 10);

    assert.equal(calls, 1);
    assert.deepEqual(result.data, [{ id: 'only-row' }]);
    assert.equal(result.error, null);
  });

  it('returns an empty audience rather than a misleading partial result on page errors', async () => {
    const failure = { message: 'later page failed' };
    const result = await fetchAllSupabasePages(async (from) => ({
      data: from === 0 ? [{ id: 1 }, { id: 2 }] : null,
      error: from === 0 ? null : failure,
    }), 2);

    assert.equal(result.data, null);
    assert.equal(result.error, failure);
  });

  it('rejects an invalid page size rather than looping forever', async () => {
    await assert.rejects(
      () => fetchAllSupabasePages(async () => ({ data: [], error: null }), 0),
      /pageSize must be a positive safe integer/,
    );
  });
});
