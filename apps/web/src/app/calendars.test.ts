// SPDX-License-Identifier: AGPL-3.0-or-later
import { generateKey, KeyRing, sealDecodedRecord } from '@ours/core/crypto';
import { MAX_CIPHERTEXT_BYTES } from '@ours/core/schema';
import { addDays, expand } from '@ours/core/time';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { importCalendar } from './calendars';
import { byKind, loadEntries, setBackend } from './model';
import { now, today, zone } from './select';

// A place where the clocks change, wherever the tests run.
vi.mock('./select', async (original) => ({
  ...(await original<typeof import('./select')>()),
  zone: 'Europe/London',
}));

const SPACE = 'space-1';

beforeEach(() => {
  setBackend({ mode: 'demo', deviceId: (s) => `test-${s}`, write: () => {} });
  loadEntries('a', []);
  now.value = Date.parse('2026-10-20T12:00:00Z');
});

const file = (events: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR'].join('\r\n');

const busy = (n: number, title: string, place: string) =>
  file(
    Array.from({ length: n }, (_, i) => {
      const day = addDays(today.value, 1 + Math.floor(i / 10)).replaceAll('-', '');
      const hour = String(8 + (i % 10)).padStart(2, '0');
      return [
        'BEGIN:VEVENT',
        `UID:${i}`,
        `SUMMARY:${title}`,
        `LOCATION:${place}`,
        `DTSTART:${day}T${hour}0000Z`,
        'DURATION:PT30M',
        'END:VEVENT',
      ].join('\r\n');
    }),
  );

const snapshots = () =>
  byKind('cal_snapshot').flatMap((e) => (e.rec.kind === 'cal_snapshot' ? [e] : []));

describe('a big calendar', () => {
  it('is cut to what one encrypted record can hold, and says so', () => {
    const ring = new KeyRing('user-1');
    ring.addSpaceKey(SPACE, { version: 1, key: generateKey() });
    ring.addPersonalKey({ version: 1, key: generateKey() });
    // Accents and emoji take more bytes than letters.
    for (const [title, place] of [
      ['Weekly planning with the team', 'Meeting room 4, second floor, Building C'],
      ['é'.repeat(200), '🎉'.repeat(100)],
    ] as const) {
      loadEntries('a', []);
      const r = importCalendar(busy(400, title, place), {
        name: '🎉'.repeat(40),
        owner: 'a',
        share: 'full',
        url: null,
      });
      expect(r.truncated).toBe(true);
      expect(r.events).toBeGreaterThan(40);
      const kept = snapshots();
      expect(kept).toHaveLength(2);
      for (const e of kept) {
        const sealed = sealDecodedRecord(
          ring,
          { id: e.id, space_id: SPACE, scope: e.scope },
          e.rec,
        );
        expect(sealed.ciphertext.length).toBeLessThanOrEqual(MAX_CIPHERTEXT_BYTES);
        // The soonest ones are kept.
        const items = e.rec.kind === 'cal_snapshot' ? e.rec.data.items : [];
        expect(items).toHaveLength(r.events);
        expect(items[0]?.start.slice(0, 10)).toBe(addDays(today.value, 1));
      }
    }
  });

  it('is kept whole when it fits', () => {
    const r = importCalendar(busy(300, 'Standup', 'Room 1'), {
      name: 'Work',
      owner: 'a',
      share: 'busy',
      url: null,
    });
    expect(r).toMatchObject({ events: 300, truncated: false });
  });
});

describe('the night the clocks go back', () => {
  it('keeps events at their real times, though the hour happens twice', () => {
    const nights = ['20261025T003000Z', '20261025T013000Z'];
    importCalendar(
      file(
        nights.map((s, i) =>
          [
            'BEGIN:VEVENT',
            `UID:${i}`,
            'SUMMARY:Night feed',
            `DTSTART:${s}`,
            'DURATION:PT45M',
            'END:VEVENT',
          ].join('\r\n'),
        ),
      ),
      { name: 'Baby', owner: 'a', share: 'full', url: null },
    );
    const got = snapshots()[0];
    const items = got?.rec.kind === 'cal_snapshot' ? got.rec.data.items : [];
    const spans = items.flatMap((i) =>
      expand({ ...i, rrule: null }, 0, Number.MAX_SAFE_INTEGER, zone).map((o) => [
        new Date(o.start).toISOString(),
        o.end - o.start,
      ]),
    );
    expect(spans).toEqual([
      ['2026-10-25T00:30:00.000Z', 45 * 60_000],
      ['2026-10-25T01:30:00.000Z', 45 * 60_000],
    ]);
  });
});
