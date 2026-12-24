import { MAX_SMS_SEGMENTS } from '../supabase/functions/_shared/sms-length.ts';

/** Shared acceptance limits for one authenticated SMS broadcast. */
export const MAX_RECIPIENTS_PER_BROADCAST = 2_000;
export const MAX_BROADCAST_REQUEST_BYTES = 256 * 1024;
export const MAX_SMS_SEGMENTS_PER_RECIPIENT = MAX_SMS_SEGMENTS;
export const MAX_BROADCAST_SMS_VOLUME = MAX_RECIPIENTS_PER_BROADCAST * MAX_SMS_SEGMENTS_PER_RECIPIENT;
