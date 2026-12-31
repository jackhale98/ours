// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What's uploaded for whom, under which key, and when (ADR 0018). Guards
 * review 0003 H1 too: my reminders are sealed with my own key, never the
 * shared one my partner holds.
 */
import {
  fromBase64Url,
  generateKey,
  KeyRing,
  openNotification,
  sealReminderClock,
  toBase64Url,
} from '@ours/core/crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Upload } from './remindersync';

const { ApiError } = await vi.importActual<typeof import('./api')>('./api');
type Put = { cursor: number; lists: Upload[]; clock?: unknown };
let server: Record<string, unknown>;
let puts: Put[] = [];
let asked = 0;
let answers: Error[] = [];
vi.mock('./api', async (actual) => ({
  ...(await actual<typeof import('./api')>()),
  api: async (_: string, init: { method?: string; body?: Put } = {}) => {
    if (init.method !== 'PUT') {
      asked++;
      return structuredClone(server);
    }
    const next = answers.shift();
    if (next) throw next;
    puts.push(init.body as Put);
    return { ok: true };
  },
}));

const { createEvent, loadEntries, setBackend, store } = await import('../app/model');
const { askAgain, keepReminders, listFor } = await import('./remindersync');
const { heldForUpdate, needsNewKeys } = await import('./sync');

const space = generateKey();
const ringFor = (user: string) => {
  const r = new KeyRing(user);
  r.addPersonalKey({ version: 1, key: generateKey() });
  r.addSpaceKey('s', { version: 1, key: space });
  return r;
};
const sam = ringFor('sam');
const synced = vi.fn(async () => {});
const ctx = {
  ring: sam,
  spaceId: 's',
  slot: 'a' as const,
  userId: 'sam',
  partnerId: () => 'alex',
  cursor: async () => 7,
  synced,
};
const alexsClock = () => {
  const c = sealReminderClock(space, { space_id: 's', owner: 'alex' }, 1, {
    tz: 'Asia/Tokyo',
    h12: false,
  });
  return { key_version: 1, nonce: toBase64Url(c.nonce), ciphertext: toBase64Url(c.ciphertext) };
};
const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
const plan = (title: string, over: object = {}) =>
  createEvent({
    title,
    start: `${day}T10:00`,
    end: `${day}T11:00`,
    all_day: false,
    tz: 'UTC',
    rrule: null,
    away: false,
    owner: 'both',
    status: 'confirmed',
    proposed_by: null,
    privacy: 'full',
    location: null,
    notes: null,
    countdown: false,
    stub_id: null,
    remind: { a: 60, b: 60 },
    ...over,
  });

const open = (ring: KeyRing, u: Upload, i = 0) => {
  const item = u.items[i];
  if (!item?.payload) throw new Error('no payload');
  const mine = u.to === 'me';
  const r = openNotification(
    mine ? ring.personalKey(1) : ring.spaceKey('s', 1),
    { space_id: 's', scope: mine ? 'user' : 'space', recipient: ring.userId },
    u.key_version,
    {
      nonce: fromBase64Url(item.payload.nonce),
      ciphertext: fromBase64Url(item.payload.ciphertext),
    },
    item.fire_at,
    () => false,
  );
  if (r.status !== 'show') throw new Error(r.status);
  return r.body;
};
const which = (p?: Put) => p?.lists.map((l) => `${l.to}/${l.list}`);

beforeEach(() => {
  setBackend({ mode: 'demo', deviceId: (s) => `test-${s}`, write: () => {} });
  loadEntries('a', []);
  askAgain();
  puts = [];
  answers = [];
  asked = 0;
  synced.mockClear();
  heldForUpdate.value = false;
  needsNewKeys.value = false;
  server = {
    wanted: true,
    mine: { private: null, shared: null },
    partner: { shared: null, clock: alexsClock() },
  };
});

describe('keeping the server’s reminders right', () => {
  it('mine with my own key; my partner’s with ours, on their clock, without private plans', async () => {
    plan('Dinner');
    plan('Therapy', { owner: 'a', privacy: 'busy' });
    await keepReminders(ctx);
    expect(which(puts[0])).toEqual(['me/private', 'me/shared', 'partner/shared']);
    expect(puts[0]?.cursor).toBe(7);
    expect(puts[0]?.clock).toBeTruthy();
    const [own, shared, alexs] = (puts[0] as Put).lists as [Upload, Upload, Upload];
    expect(own.items).toHaveLength(2); // and the one that asks to open the app
    expect(open(sam, own).title).toBe('Therapy');
    expect(open(sam, shared).title).toBe('Dinner');
    const alex = ringFor('alex');
    expect(open(alex, alexs)).toMatchObject({ title: 'Dinner', body: 'In 1 hour · 19:00' });
    expect(alexs.items).toHaveLength(1);
    // What's mine can't be opened with the key we share.
    expect(() => open(alex, { ...own, to: 'partner' })).toThrow();
    // And a private list for anyone else is never made.
    expect(() => listFor(ctx, 'partner', 'private', [])).toThrow();
  });

  it('my partner’s own device comes to the same shared list', async () => {
    plan('Dinner');
    await keepReminders(ctx);
    const fromSam = puts[0]?.lists[2] as Upload;
    const { planList } = await import('./reminderplan');
    const alex = {
      ring: ringFor('alex'),
      spaceId: 's',
      userId: 'alex',
      partnerId: () => 'sam',
    };
    const own = listFor(
      alex,
      'me',
      'shared',
      planList('shared', 'b', { tz: 'Asia/Tokyo', h12: false }),
    );
    expect(own.digest).toBe(fromSam.digest);
    expect(own.upload().items.map((i) => i.uid)).toEqual(fromSam.items.map((i) => i.uid));
  });

  it('uploads only what changed, and nothing when nothing did', async () => {
    plan('Dinner', { remind: { a: null, b: 60 } });
    await keepReminders(ctx);
    await keepReminders(ctx);
    expect(puts).toHaveLength(1);
    expect(asked).toBe(1);
    plan('Lunch', { remind: { a: null, b: 30 } });
    await keepReminders(ctx);
    expect(which(puts[1])).toEqual(['partner/shared']);
  });

  it('a device without notifications still keeps my partner’s right; and does nothing if neither wants them', async () => {
    plan('Dinner');
    server = { ...server, wanted: false };
    await keepReminders(ctx);
    expect(which(puts[0])).toEqual(['partner/shared']);
    askAgain();
    server = { ...server, partner: null };
    await keepReminders(ctx);
    expect(puts).toHaveLength(1);
  });

  it('syncs and plans again when it hadn’t seen everything', async () => {
    plan('Dinner');
    answers = [new ApiError(409, 'behind', '')];
    synced.mockImplementationOnce(async () => void plan('Lunch'));
    await keepReminders(ctx);
    expect(synced).toHaveBeenCalledOnce();
    expect(puts[0]?.lists[1]?.items).toHaveLength(2);
  });

  it('is worth another try when the server is busy or out of reach, not when it says no', async () => {
    plan('Dinner');
    for (const status of [0, 429, 503]) {
      answers = [new ApiError(status, 'x', '')];
      await expect(keepReminders(ctx)).rejects.toThrow();
    }
    answers = [new ApiError(422, 'invalid', '')];
    await keepReminders(ctx);
    expect(puts).toHaveLength(0);
  });

  it('doesn’t replace a fuller list while it can’t read everything', async () => {
    plan('Dinner');
    heldForUpdate.value = true;
    server = {
      ...server,
      mine: { private: null, shared: 'made-by-a-newer-version' },
    };
    await keepReminders(ctx);
    // Nothing there yet for my private plans: better some than none.
    expect(which(puts[0])).toEqual(['me/private']);
  });

  it('sends past ones by name only', () => {
    plan('Dinner');
    const now = Date.now();
    const past = { fire_at: now - 3_600_000, expires_at: now + 3_600_000, title: 'x', body: 'y' };
    const l = listFor(ctx, 'me', 'shared', [past]).upload(now);
    expect(l.items[0]).toEqual({
      uid: expect.any(String),
      fire_at: past.fire_at,
      expires_at: past.expires_at,
    });
    expect(store.value.entries).toHaveLength(1);
  });
});
