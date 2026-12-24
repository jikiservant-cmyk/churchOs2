import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_BROADCAST_REQUEST_BYTES,
  MAX_BROADCAST_SMS_VOLUME,
  MAX_RECIPIENTS_PER_BROADCAST,
  MAX_SMS_SEGMENTS_PER_RECIPIENT,
} from '../lib/sms-broadcast-limits.ts';

const enqueueRoute = readFileSync(new URL('../app/api/sms/enqueue/route.ts', import.meta.url), 'utf8');
const queueActions = readFileSync(new URL('../lib/queue-actions.ts', import.meta.url), 'utf8');
const smsDispatch = readFileSync(new URL('../lib/sms-dispatch.ts', import.meta.url), 'utf8');
const composer = readFileSync(new URL('../components/BroadcastComposer.tsx', import.meta.url), 'utf8');

test('broadcast limits allow 2,000 recipients and four SMS segments each', () => {
  assert.equal(MAX_RECIPIENTS_PER_BROADCAST, 2_000);
  assert.equal(MAX_SMS_SEGMENTS_PER_RECIPIENT, 4);
  assert.equal(MAX_BROADCAST_SMS_VOLUME, 8_000);
  assert.ok(MAX_BROADCAST_REQUEST_BYTES >= 200_000);
});

test('HTTP enqueue route and durable queue action share the 2,000 recipient cap', () => {
  assert.match(enqueueRoute, /recipients\.length > MAX_RECIPIENTS_PER_BROADCAST/);
  assert.match(enqueueRoute, /MAX_BROADCAST_REQUEST_BYTES/);
  assert.match(enqueueRoute, /RECIPIENT_LOOKUP_CHUNK_SIZE = 100/);
  assert.match(enqueueRoute, /\.in\('id', idChunk\)/);
  assert.match(enqueueRoute, /\.from\('new_converts'\)[\s\S]*?\.select\('id, name, contact'\)/);
  assert.match(enqueueRoute, /full_name: convert\.name,[\s\S]*?phone_number: convert\.contact/);
  assert.match(queueActions, /params\.recipients\.length > MAX_RECIPIENTS_PER_BROADCAST/);
  assert.doesNotMatch(queueActions, /recipients\.length > 250/);
});

test('2,000-row queue insertion count and batch reads are not capped by the REST response page', () => {
  assert.match(queueActions, /enqueued: rows\.length/);
  assert.match(queueActions, /fetchAllSupabasePages/);
  assert.match(queueActions, /\.range\(from, to\)/);
  assert.match(queueActions, /durable queue recovery will retry/);
});

test('hourly volume buckets can admit one maximum broadcast without removing volume protection', () => {
  assert.match(enqueueRoute, /const personalizedMessage = message/);
  assert.match(enqueueRoute, /smsVolume \+= smsSegmentCount\(personalizedMessage\)/);
  assert.match(enqueueRoute, /smsVolume > MAX_BROADCAST_SMS_VOLUME/);
  assert.match(enqueueRoute, /namespace: 'sms-volume-account',[\s\S]*?limit: MAX_BROADCAST_SMS_VOLUME/);
  assert.match(enqueueRoute, /namespace: 'sms-volume-tenant',[\s\S]*?limit: MAX_BROADCAST_SMS_VOLUME/);
  assert.match(smsDispatch, /namespace: 'sms-volume-tenant',[\s\S]*?limit: MAX_BROADCAST_SMS_VOLUME/);
});

test('composer caps selection and sends only server-verifiable recipient IDs', () => {
  assert.match(composer, /selected\.slice\(0, limit\)/);
  assert.match(composer, /max=\{MAX_RECIPIENTS_PER_BROADCAST\}/);
  assert.match(composer, /recipients: finalMembers\.map\(m => \(\{ id: m\.id \}\)\)/);
  assert.doesNotMatch(composer, /recipientIds:/);
});
