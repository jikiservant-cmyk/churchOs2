export const SUPABASE_PAGE_SIZE = 1000;

export interface SupabasePageResult<T> {
  data: T[] | null;
  error: unknown | null;
}

/**
 * Fetch every row from a Supabase/PostgREST query without relying on the server's
 * default max-row response size. `fetchPage` must apply the same filters and a
 * stable order for each inclusive range.
 */
export async function fetchAllSupabasePages<T>(
  fetchPage: (from: number, to: number) => PromiseLike<SupabasePageResult<T>>,
  pageSize = SUPABASE_PAGE_SIZE,
): Promise<SupabasePageResult<T>> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new RangeError('pageSize must be a positive safe integer');
  }

  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await fetchPage(from, from + pageSize - 1);
    if (error) {
      // Do not return a partial audience as though it were complete. The caller
      // can log the error and fail closed with an empty recipient list.
      return { data: null, error };
    }

    const page = data ?? [];
    rows.push(...page);
    if (page.length < pageSize) return { data: rows, error: null };
  }
}
