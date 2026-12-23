// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DecodedRecord, EnvelopeInput } from '@ours/core/schema';
import { MAX_PUSH, MAX_PUSH_BYTES } from '@ours/core/sync';
import { describe, expect, it } from 'vitest';
import type { OutboxEntry } from './db';
import { combine, nameRecord, nextBatch, refusedText, tooLarge } from './outbox';

const entry = (id: string, size = 100, held?: OutboxEntry['held']): OutboxEntry => ({
  envelope: { id, ciphertext: 'x'.repeat(size) } as EnvelopeInput,
  base_rev: 0,
  ...(held ? { held } : {}),
});
const ids = (list: OutboxEntry[]) => list.map((o) => o.envelope.id);

describe('nextBatch', () => {
  it('leaves out refused changes and ones to skip in this pass', () => {
    const all = [entry('a'), entry('b', 100, { reason: 'quota', at: 1 }), entry('c'), entry('d')];
    expect(ids(nextBatch(all, new Set(['c'])))).toEqual(['a', 'd']);
  });

  it('stays under the count and well under the size of one request', () => {
    const many = Array.from({ length: MAX_PUSH + 20 }, (_, i) => entry(`n${i}`));
    expect(nextBatch(many)).toHaveLength(MAX_PUSH);
    expect(nextBatch(many, new Set(), 3)).toHaveLength(3);
    const big = Array.from({ length: 40 }, (_, i) => entry(`b${i}`, 80_000));
    const batch = nextBatch(big);
    expect(batch.length).toBeGreaterThan(1);
    expect(JSON.stringify(batch).length).toBeLessThan(MAX_PUSH_BYTES * 0.8);
  });

  it('sends a big change by itself rather than never', () => {
    expect(ids(nextBatch([entry('huge', MAX_PUSH_BYTES), entry('b')]))).toEqual(['huge']);
  });
});

describe('tooLarge', () => {
  it('allows 64 KB of ciphertext as base64, and no more', () => {
    expect(tooLarge('x'.repeat(87_382))).toBe(false);
    expect(tooLarge('x'.repeat(87_383))).toBe(true);
  });
});

type Settings = Extract<DecodedRecord, { kind: 'settings'; deleted: false }>;
const settingsAt = (at: number, data: Settings['data']): Settings => ({
  kind: 'settings',
  deleted: false,
  data,
  updated_at: at,
  device_id: `d${at}`,
});

describe('combine', () => {
  const writer = { now: 100, device_id: 'me' };
  it('keeps what another window changed when this one is behind', () => {
    const loaded = settingsAt(1, { week_start: 1 });
    const other = settingsAt(5, { week_start: 1, evening: { start: '18:00', end: '22:00' } });
    const mine = settingsAt(9, { week_start: 0 });
    const r = combine(loaded, mine, other, writer);
    expect(r?.data).toMatchObject({ week_start: 0, evening: { start: '18:00', end: '22:00' } });
    // Later than both, so it wins everywhere.
    expect(r?.updated_at).toBeGreaterThan(5);
  });
});

describe('refusedText', () => {
  const rec = (kind: DecodedRecord['kind'], data: object) =>
    ({ kind, deleted: false, data, updated_at: 1, device_id: 'd' }) as DecodedRecord;
  it('names what wasn’t saved, why, and what to do', () => {
    const work = nameRecord(rec('calendar', { name: 'Work' }));
    expect(work).toBe('the calendar “Work”');
    // A calendar is two records, and is named once.
    const both = [
      { id: '1', reason: 'too_large' as const, what: work },
      { id: '2', reason: 'too_large' as const, what: work },
    ];
    expect(refusedText(both, 'Sam')).toEqual([
      'Too big to sync, so Sam can’t see it: the calendar “Work”. Make it shorter, or delete it.',
    ]);
    expect(
      refusedText([{ id: '1', reason: 'quota', what: 'the plan “Dinner”' }], 'Sam')[0],
    ).toMatch(/^Your space is full, so this is only on this device: the plan “Dinner”\./);
  });

  it('doesn’t repeat a note’s text', () => {
    expect(nameRecord(rec('comment', { text: 'secret' }))).toBe('a note');
    expect(nameRecord(null)).toBe('a change');
  });
});
