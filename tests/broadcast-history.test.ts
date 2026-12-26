import test from 'node:test';
import assert from 'node:assert/strict';
import {
  broadcastIdFromIdempotencyKey,
  buildBroadcastHistory,
  type BroadcastQueueHistoryRow,
  type BroadcastLogHistoryRow,
} from '../lib/broadcast-history.ts';

const batchA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const batchB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const at = '2026-12-04T10:00:00.000Z';

function findBroadcast(groups: ReturnType<typeof buildBroadcastHistory>, id: string) {
  const item = groups.flatMap((group) => group.messages).find((message) => message.id === `queue:${id}`);
  assert.ok(item, `expected broadcast ${id} in history`);
  return item;
}

test('broadcast history counts only sent queue rows; pending and failed remain separate', () => {
  const rows: BroadcastQueueHistoryRow[] = [
    { idempotency_key: `bcast_${batchA}_member-1_0`, body: 'Welcome', status: 'sent', created_at: at },
    { idempotency_key: `bcast_${batchA}_convert-2_1`, body: 'Welcome', status: 'PENDING', created_at: at },
    { idempotency_key: `bcast_${batchA}_guest-3_2`, body: 'Welcome', status: 'failed', created_at: at },
    { idempotency_key: `bcast_${batchA}_guest-4_3`, body: 'Welcome', status: 'processing', created_at: at },
  ];

  const history = buildBroadcastHistory(rows, [], new Set([batchA]));
  const broadcast = findBroadcast(history, batchA);
  assert.equal(broadcast.count, 4);
  assert.equal(broadcast.sentCount, 1);
  assert.equal(broadcast.failedCount, 1);
  assert.equal(broadcast.pendingCount, 2);
  assert.equal(broadcast.statusLabel, 'Sending');
});

test('an all-pending batch is shown as queued, never sent', () => {
  const history = buildBroadcastHistory([
    { idempotency_key: `bcast_${batchA}_convert-1_0`, body: 'Hello', status: 'pending', created_at: at },
    { idempotency_key: `bcast_${batchA}_guest-2_1`, body: 'Hello', status: 'pending', created_at: at },
  ], [], new Set([batchA]));
  const broadcast = findBroadcast(history, batchA);
  assert.equal(broadcast.sentCount, 0);
  assert.equal(broadcast.pendingCount, 2);
  assert.equal(broadcast.statusLabel, 'Queued');
});

test('separate batches with identical message and date stay separate; personalized text is not misrepresented', () => {
  const history = buildBroadcastHistory([
    { idempotency_key: `bcast_${batchA}_guest-1_0`, body: 'Hello Grace', status: 'sent', created_at: at },
    { idempotency_key: `bcast_${batchA}_guest-2_1`, body: 'Hello Mark', status: 'sent', created_at: at },
    { idempotency_key: `bcast_${batchB}_guest-3_0`, body: 'Same public message', status: 'sent', created_at: at },
  ], [], new Set([batchA, batchB]));

  assert.equal(history.flatMap((group) => group.messages).length, 2);
  assert.equal(findBroadcast(history, batchA).message, 'Personalized message (text varies by recipient)');
  assert.equal(findBroadcast(history, batchA).sentCount, 2);
  assert.equal(findBroadcast(history, batchB).message, 'Same public message');
});

test('queue-backed logs are not duplicated, and legacy pending logs are not counted as sent', () => {
  const logs: BroadcastLogHistoryRow[] = [
    { idempotency_key: `bcast_${batchA}_guest-1_0`, body: 'Hello', status: 'Queued', created_at: at },
    { idempotency_key: 'manual-message-001', body: 'Old announcement', status: 'PENDING', created_at: at },
    { idempotency_key: 'manual-message-002', body: 'Old announcement', status: 'FAILED', created_at: at },
  ];

  const history = buildBroadcastHistory([
    { idempotency_key: `bcast_${batchA}_guest-1_0`, body: 'Hello', status: 'sent', created_at: at },
  ], logs, new Set([batchA]));
  const items = history.flatMap((group) => group.messages);
  assert.equal(items.length, 2);
  const legacy = items.find((item) => item.message === 'Old announcement');
  assert.ok(legacy);
  assert.equal(legacy.sentCount, 0);
  assert.equal(legacy.pendingCount, 1);
  assert.equal(legacy.failedCount, 1);
  assert.equal(legacy.statusLabel, 'Sending');
});

test('broadcast ID parser accepts only valid batch-key prefixes', () => {
  assert.equal(broadcastIdFromIdempotencyKey(`bcast_${batchA}_recipient_0`), batchA);
  assert.equal(broadcastIdFromIdempotencyKey('bcast_not-a-uuid_recipient_0'), null);
  assert.equal(broadcastIdFromIdempotencyKey('manual-message-001'), null);
});
