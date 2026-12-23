// SPDX-License-Identifier: AGPL-3.0-or-later
/** The parts of sending changes that are only decisions (used by sync.ts). */
import { type DecodedRecord, MAX_CIPHERTEXT_BYTES } from '@ours/core/schema';
import { MAX_PUSH, MAX_PUSH_BYTES, mergeRecord } from '@ours/core/sync';
import type { HeldReason, OutboxEntry } from './db';

/** Well under the server's limit for one request. */
export const PUSH_BUDGET = Math.floor(MAX_PUSH_BYTES * 0.75);
/** An envelope's fields besides its ciphertext, as JSON, rounded up. */
const ENVELOPE_OVERHEAD = 600;

export const tooLarge = (ciphertext: string) =>
  ciphertext.length > Math.ceil((MAX_CIPHERTEXT_BYTES * 4) / 3);

/**
 * The next changes to send: at most `limit`, small enough together for one
 * request, leaving out what the server has refused and what this pass can't send.
 */
export function nextBatch(
  entries: readonly OutboxEntry[],
  skip: ReadonlySet<string> = new Set(),
  limit = MAX_PUSH,
): OutboxEntry[] {
  const out: OutboxEntry[] = [];
  let bytes = 0;
  for (const o of entries) {
    if (out.length >= limit) break;
    if (o.held || skip.has(o.envelope.id)) continue;
    const size = o.envelope.ciphertext.length + ENVELOPE_OVERHEAD;
    if (out.length && bytes + size > PUSH_BUDGET) continue;
    bytes += size;
    out.push(o);
  }
  return out;
}

/**
 * What to keep when this window saves a record that another window changed
 * since this one loaded it: `loaded` is what the person was looking at, `mine`
 * what they saved, `stored` what's on the device now. `null`: what's stored
 * already says it all.
 */
export function combine(
  loaded: DecodedRecord | undefined,
  mine: DecodedRecord,
  stored: DecodedRecord,
  writer: { now: number; device_id: string },
): DecodedRecord | null {
  const r = mergeRecord(loaded, mine, stored, true, writer);
  return r.action === 'take-remote' ? null : r.record;
}

/** A change the server refused, kept on this device. */
export interface Refused {
  id: string;
  reason: HeldReason;
  /** What it is, to name it: "Imported calendar “Work”". */
  what: string;
}

const KINDS: Partial<Record<DecodedRecord['kind'], string>> = {
  event: 'the plan',
  list: 'the list',
  item: 'the list item',
  comment: 'a note',
  checkin: 'a check-in',
  calendar: 'the calendar',
  cal_snapshot: 'the calendar',
  settings: 'your settings',
};

export function nameRecord(rec: DecodedRecord | null): string {
  if (!rec) return 'a change';
  const kind = KINDS[rec.kind] ?? 'a change';
  const d = (rec.deleted ? null : rec.data) as {
    title?: string;
    name?: string;
    text?: string;
  } | null;
  const name = rec.kind === 'comment' ? undefined : (d?.title ?? d?.name ?? d?.text);
  return name ? `${kind} “${name.length > 40 ? `${name.slice(0, 39)}…` : name}”` : kind;
}

const few = (names: string[]) => {
  if (names.length <= 2) return names.join(' and ');
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
};

/** What to tell the person about changes the server refused, one sentence or two per reason. */
export function refusedText(refused: readonly Refused[], partner: string): string[] {
  // One calendar is two records (yours in full, and what your partner sees).
  const of = (reason: HeldReason) => [
    ...new Set(refused.filter((r) => r.reason === reason).map((r) => r.what)),
  ];
  const out: string[] = [];
  const quota = of('quota');
  if (quota.length)
    out.push(
      `Your space is full, so ${quota.length === 1 ? 'this is' : 'these are'} only on this device: ${few(quota)}. Delete something big, like an imported calendar, then try again.`,
    );
  const large = of('too_large');
  const it = large.length === 1 ? 'it' : 'them';
  if (large.length)
    out.push(
      `Too big to sync, so ${partner} can’t see ${it}: ${few(large)}. Make ${it} shorter, or delete ${it}.`,
    );
  const other = of('refused');
  if (other.length)
    out.push(
      `The server didn’t accept ${few(other)}. ${other.length === 1 ? 'It’s' : 'They’re'} only on this device.`,
    );
  return out;
}
