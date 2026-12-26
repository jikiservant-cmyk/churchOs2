export type BroadcastQueueHistoryRow = {
  idempotency_key: string | null;
  body: string | null;
  status: string | null;
  created_at: string | null;
};

export type BroadcastLogHistoryRow = {
  idempotency_key: string | null;
  body: string | null;
  status: string | null;
  created_at: string | null;
};

export type BroadcastHistoryItem = {
  id: string;
  message: string;
  created_at: string;
  count: number;
  sentCount: number;
  failedCount: number;
  pendingCount: number;
  cancelledCount: number;
  statusLabel: 'Queued' | 'Sending' | 'Sent' | 'Partial' | 'Failed' | 'Cancelled';
};

export type BroadcastHistoryDateGroup = {
  dateStr: string;
  messages: BroadcastHistoryItem[];
  sortTime: number;
};

const BROADCAST_KEY = /^bcast_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_/i;

export function broadcastIdFromIdempotencyKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.match(BROADCAST_KEY)?.[1]?.toLowerCase() ?? null;
}

function normalizedStatus(status: string | null | undefined): string {
  return typeof status === 'string' ? status.trim().toLowerCase() : '';
}

function dateParts(value: string | null | undefined): { label: string; time: number; key: string } {
  const parsedTime = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsedTime)) return { label: 'Unknown Date', time: 0, key: 'unknown' };

  const date = new Date(parsedTime);
  return {
    label: date.toLocaleDateString(undefined, {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }),
    time: parsedTime,
    key: `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`,
  };
}

function statusLabel(counts: Omit<BroadcastHistoryItem, 'id' | 'message' | 'created_at' | 'count' | 'statusLabel'>, total: number): BroadcastHistoryItem['statusLabel'] {
  if (counts.pendingCount > 0) {
    return counts.sentCount + counts.failedCount + counts.cancelledCount === 0 ? 'Queued' : 'Sending';
  }
  if (counts.sentCount === 0 && counts.failedCount === 0 && counts.cancelledCount > 0) return 'Cancelled';
  if (counts.sentCount === 0 && counts.failedCount > 0) return 'Failed';
  if (counts.failedCount > 0 || counts.cancelledCount > 0) return 'Partial';
  return total > 0 && counts.sentCount === total ? 'Sent' : 'Queued';
}

function addToDateGroups(groups: Map<string, BroadcastHistoryDateGroup>, item: BroadcastHistoryItem) {
  const parts = dateParts(item.created_at);
  let group = groups.get(parts.key);
  if (!group) {
    group = { dateStr: parts.label, messages: [], sortTime: parts.time };
    groups.set(parts.key, group);
  }
  group.messages.push(item);
  group.sortTime = Math.max(group.sortTime, parts.time);
}

/**
 * Build history from durable broadcast queue rows plus legacy SMS logs.
 * Queue rows are grouped by their stable batch UUID; pending/processing rows
 * are never counted as sent. Logs only supply history not already represented
 * by a successfully loaded queue batch.
 */
export function buildBroadcastHistory(
  queueRows: BroadcastQueueHistoryRow[],
  logRows: BroadcastLogHistoryRow[],
  loadedQueueBatchIds: ReadonlySet<string>,
): BroadcastHistoryDateGroup[] {
  const queueBatches = new Map<string, BroadcastQueueHistoryRow[]>();
  for (const row of queueRows) {
    const batchId = broadcastIdFromIdempotencyKey(row.idempotency_key);
    if (!batchId) continue;
    const rows = queueBatches.get(batchId) ?? [];
    rows.push(row);
    queueBatches.set(batchId, rows);
  }

  const dateGroups = new Map<string, BroadcastHistoryDateGroup>();
  for (const [batchId, rows] of queueBatches) {
    const validTimes = rows
      .map((row) => row.created_at ? Date.parse(row.created_at) : Number.NaN)
      .filter(Number.isFinite);
    const createdAt = validTimes.length
      ? new Date(Math.min(...validTimes)).toISOString()
      : new Date(0).toISOString();
    const distinctBodies = [...new Set(rows.map((row) => row.body?.trim()).filter((body): body is string => Boolean(body)))];
    const message = distinctBodies.length > 1
      ? 'Personalized message (text varies by recipient)'
      : distinctBodies[0] ?? '(Message text unavailable)';

    let sentCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    for (const row of rows) {
      switch (normalizedStatus(row.status)) {
        case 'sent':
          sentCount++;
          break;
        case 'failed':
          failedCount++;
          break;
        case 'cancelled':
          cancelledCount++;
          break;
      }
    }
    const count = rows.length;
    const pendingCount = count - sentCount - failedCount - cancelledCount;
    const counts = { sentCount, failedCount, pendingCount, cancelledCount };
    addToDateGroups(dateGroups, {
      id: `queue:${batchId}`,
      message,
      created_at: createdAt,
      count,
      ...counts,
      statusLabel: statusLabel(counts, count),
    });
  }

  // Preserve the established date/message grouping for legacy logs that do not
  // have a successfully loaded queue batch, while suppressing matching logs to
  // avoid showing the same current broadcast twice.
  const legacyGroups = new Map<string, {
    message: string;
    created_at: string;
    sentCount: number;
    failedCount: number;
    pendingCount: number;
    cancelledCount: number;
  }>();
  for (const row of logRows) {
    const batchId = broadcastIdFromIdempotencyKey(row.idempotency_key);
    if (batchId && loadedQueueBatchIds.has(batchId)) continue;

    const message = row.body?.trim() || '(Message text unavailable)';
    const parts = dateParts(row.created_at);
    const key = `${parts.key}\u0000${message}`;
    let group = legacyGroups.get(key);
    if (!group) {
      group = { message, created_at: row.created_at ?? new Date(0).toISOString(), sentCount: 0, failedCount: 0, pendingCount: 0, cancelledCount: 0 };
      legacyGroups.set(key, group);
    }

    const state = normalizedStatus(row.status);
    if (state === 'failed') group.failedCount++;
    else if (state === 'cancelled') group.cancelledCount++;
    else if (['sent', 'queued', 'delivered', 'success'].includes(state)) group.sentCount++;
    else group.pendingCount++;
  }

  for (const [key, group] of legacyGroups) {
    const batchId = broadcastIdFromIdempotencyKey(key.slice(key.indexOf('\u0000') + 1));
    const count = group.sentCount + group.failedCount + group.pendingCount + group.cancelledCount;
    const counts = {
      sentCount: group.sentCount,
      failedCount: group.failedCount,
      pendingCount: group.pendingCount,
      cancelledCount: group.cancelledCount,
    };
    addToDateGroups(dateGroups, {
      id: `legacy:${key}`,
      message: group.message,
      created_at: group.created_at,
      count,
      ...counts,
      statusLabel: statusLabel(counts, count),
    });
    // Keep the variable intentionally scoped to parsing only; legacy entries
    // remain identified by their date/message signature, not a guessed batch.
    void batchId;
  }

  return [...dateGroups.values()]
    .map((group) => ({
      ...group,
      messages: group.messages.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    }))
    .sort((a, b) => b.sortTime - a.sortTime);
}
