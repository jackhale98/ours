// SPDX-License-Identifier: AGPL-3.0-or-later
/** A notification for the partner waits for its record and for a connection. */
import { fromBase64Url, generateKey, KeyRing, openNotification } from '@ours/core/crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kv = new Map<string, unknown>();
const outbox = new Set<string>();
vi.mock('./db', () => {
  const store = {
    get: async (k: string) => kv.get(k),
    put: async (v: unknown, k: string) => void kv.set(k, v),
  };
  const d = {
    get: async (_: string, id: string) => (outbox.has(id) ? {} : undefined),
    transaction: () => ({ store, done: Promise.resolve() }),
  };
  return {
    kvGet: store.get,
    kvSet: async (k: string, v: unknown) => void kv.set(k, v),
    withDb: (fn: (x: typeof d) => unknown) => fn(d),
  };
});
const { ApiError } = await vi.importActual<typeof import('./api')>('./api');
type Sent = { payload: { nonce: string; ciphertext: string }; ttl_seconds: number };
let sent: Sent[] = [];
let fail: Error | null = null;
vi.mock('./api', async (actual) => ({
  ...(await actual<typeof import('./api')>()),
  api: async (path: string, init: { body: Sent }) => {
    if (path !== '/push/notify') return {};
    if (fail) throw fail;
    sent.push(init.body);
  },
}));
vi.stubGlobal('window', { addEventListener: () => {} });
vi.stubGlobal('document', { addEventListener: () => {}, visibilityState: 'visible' });

const { flushNotices, notifyPartner, startNotifications } = await import('./notify');
const ring = new KeyRing('sam');
ring.addPersonalKey({ version: 1, key: generateKey() });
ring.addSpaceKey('s', { version: 1, key: generateKey() });
const waiting = () => (kv.get('notices') as unknown[] | undefined)?.length ?? 0;
const settled = () => new Promise((r) => setTimeout(r, 20));
const ask = {
  title: 'Sam asked: Dinner',
  body: 'Friday',
  record_id: 'p1',
  kind: 'proposal',
} as const;

beforeEach(async () => {
  kv.clear();
  outbox.clear();
  sent = [];
  fail = null;
  await startNotifications({
    ring,
    spaceId: 's',
    slot: 'a',
    userId: 'sam',
    partnerId: () => 'alex',
    synced: async () => {},
    cursor: async () => 0,
  });
});

describe('telling the partner', () => {
  it('waits, sealed, while offline and goes out after a later sync', async () => {
    fail = new ApiError(0, 'offline', 'You seem to be offline.');
    notifyPartner(ask);
    await settled();
    expect(waiting()).toBe(1);
    expect(JSON.stringify(kv.get('notices'))).not.toContain('Dinner');
    fail = null;
    await flushNotices();
    expect(waiting()).toBe(0);
    const p = sent[0]?.payload;
    const opened = openNotification(
      ring.spaceKey('s', 1),
      { space_id: 's', scope: 'space', recipient: 'alex' },
      1,
      { nonce: fromBase64Url(p?.nonce ?? ''), ciphertext: fromBase64Url(p?.ciphertext ?? '') },
      Date.now(),
      () => false,
    );
    expect(opened).toMatchObject({ status: 'show', body: { title: 'Sam asked: Dinner' } });
    await flushNotices();
    expect(sent).toHaveLength(1);
  });

  it('is never sent before the plan it is about', async () => {
    outbox.add('p1');
    notifyPartner(ask);
    await settled();
    expect(sent).toHaveLength(0);
    outbox.clear();
    await flushNotices();
    expect(sent).toHaveLength(1);
  });

  it('is dropped when the server says no, or after a day', async () => {
    fail = new ApiError(409, 'stale_key', 'Keys changed');
    notifyPartner(ask);
    await settled();
    expect(waiting()).toBe(0);
    fail = new ApiError(0, 'offline', '');
    notifyPartner(ask);
    await settled();
    fail = null;
    vi.useFakeTimers({ now: Date.now() + 25 * 3_600_000 });
    await flushNotices();
    vi.useRealTimers();
    expect(sent).toHaveLength(0);
    expect(waiting()).toBe(0);
  });
});
