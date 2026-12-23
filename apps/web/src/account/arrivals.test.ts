// SPDX-License-Identifier: AGPL-3.0-or-later
import { generateKey, KeyRing } from '@ours/core/crypto';
import type { DecodedRecord, Envelope } from '@ours/core/schema';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kv = new Map<string, unknown>();
vi.mock('./db', () => ({
  kvGet: async (k: string) => kv.get(k),
  kvSet: async (k: string, v: unknown) => void kv.set(k, v),
}));
const box = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => box.get(k) ?? null,
  setItem: (k: string, v: string) => void box.set(k, v),
});

const { arrived, clearArrivals, gone, loadArrivals, noteArrivals, startArrivals } = await import(
  './arrivals'
);

const NOW = Date.UTC(2026, 10, 1, 12);
const HOUR = 3_600_000;
const ring = new KeyRing('sam');
ring.addPersonalKey({ version: 1, key: generateKey() });
const who = { ring, spaceId: 's', userId: 'sam' };

const plan = (updated_at: number, patch: object = {}) =>
  ({
    kind: 'event',
    deleted: false,
    updated_at,
    device_id: 'd',
    data: {
      title: 'Dinner at Rosa’s',
      start: '2026-11-06T19:00',
      end: '2026-11-06T21:00',
      all_day: false,
      tz: 'UTC',
      rrule: null,
      status: 'confirmed',
      privacy: 'full',
      ...patch,
    },
  }) as unknown as DecodedRecord;
const removal = (updated_at: number) =>
  ({ kind: 'event', deleted: true, data: null, updated_at, device_id: 'd' }) as DecodedRecord;
const from = (rec: DecodedRecord, by = 'alex') => ({
  id: 'p1',
  envelope: { updated_by: by } as Envelope,
  rec,
});
const none = () => undefined;

beforeEach(async () => {
  kv.clear();
  box.clear();
  await loadArrivals(who, () => []);
});

describe('what arrived from the partner', () => {
  it('nothing is new on a device that is still getting everything for the first time', async () => {
    await noteArrivals(who, [from(plan(NOW))], none, NOW);
    expect(arrived.value).toBeNull();
    startArrivals();
    await noteArrivals(who, [from(plan(NOW))], none, NOW);
    expect(arrived.value).toEqual({ p1: NOW });
  });

  it('a change made offline before I last looked is still new when it gets here', async () => {
    startArrivals();
    clearArrivals();
    await noteArrivals(who, [from(plan(NOW - 24 * HOUR))], none, NOW);
    expect(arrived.value).toEqual({ p1: NOW });
    clearArrivals();
    expect(arrived.value).toEqual({});
  });

  it('my own changes, and records only sealed again, are not news', async () => {
    startArrivals();
    await noteArrivals(who, [from(plan(NOW), 'sam')], none, NOW);
    await noteArrivals(who, [from(plan(NOW))], () => plan(NOW), NOW);
    expect(arrived.value).toEqual({});
  });

  it('a removed plan is named, and its name is only stored sealed', async () => {
    startArrivals();
    await noteArrivals(who, [from(removal(NOW))], () => plan(NOW - HOUR), NOW);
    expect(gone.value).toMatchObject([{ id: 'p1', title: 'Dinner at Rosa’s' }]);
    const stored = JSON.stringify([...kv.values(), ...box.values()]);
    expect(stored).toContain('ciphertext');
    expect(stored).not.toContain('Dinner');
    clearArrivals();
    expect(gone.value).toEqual([]);
  });

  it('a removed plan is still there after the app was closed', async () => {
    startArrivals();
    const t = Date.now();
    const soon = new Date(t + 48 * HOUR).toISOString().slice(0, 16);
    const later = new Date(t + 50 * HOUR).toISOString().slice(0, 16);
    await noteArrivals(who, [from(removal(t))], () => plan(1, { start: soon, end: later }), t);
    gone.value = [];
    await loadArrivals(who, () => []);
    expect(gone.value).toMatchObject([{ title: 'Dinner at Rosa’s' }]);
  });

  it('removing private, declined or past plans says nothing', async () => {
    startArrivals();
    for (const patch of [
      { privacy: 'busy' },
      { status: 'declined' },
      { start: '2026-10-01T19:00', end: '2026-10-01T21:00' },
    ])
      await noteArrivals(who, [from(removal(NOW))], () => plan(1, patch), NOW);
    expect(gone.value).toEqual([]);
  });

  it('carries over what was unseen before arrivals were kept', async () => {
    box.clear();
    box.set('ours-seen-at', String(NOW));
    await loadArrivals(who, () => [
      { id: 'old', updated_at: NOW - 1 },
      { id: 'new', updated_at: NOW + 1 },
    ]);
    expect(arrived.value).toEqual({ new: NOW + 1 });
  });
});
