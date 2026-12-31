// SPDX-License-Identifier: AGPL-3.0-or-later
/** A subscription that went missing comes back by itself, or the app says so (ADR 0018). */
import { generateKey, KeyRing } from '@ours/core/crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kv = new Map<string, unknown>();
vi.mock('./db', () => ({
  kvGet: async (k: string) => kv.get(k),
  kvSet: async (k: string, v: unknown) => void kv.set(k, v),
  withDb: async () => undefined,
}));
const { ApiError } = await vi.importActual<typeof import('./api')>('./api');
let config: Record<string, unknown> | null;
const told: string[] = [];
vi.mock('./api', async (actual) => ({
  ...(await actual<typeof import('./api')>()),
  api: async (path: string, init: { method?: string; body?: { endpoint: string } } = {}) => {
    if (!config) throw new ApiError(0, 'offline', '');
    if (path === '/push/config') return config;
    if (path === '/push/subscription')
      told.push(init.method === 'PUT' ? (init.body?.endpoint ?? '') : 'off');
    return {};
  },
}));
const keepReminders = vi.fn(async () => {});
vi.mock('./remindersync', () => ({ keepReminders, askAgain: () => {} }));

const KEY = 'AQID'; // 1, 2, 3
let made = 0;
let current: { endpoint: string } | null;
let refuse = false;
const subscription = (endpoint: string, key = [1, 2, 3]) => {
  const sub = {
    endpoint,
    options: { applicationServerKey: Uint8Array.from(key).buffer },
    toJSON: () => ({ keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => {
      if (current === sub) current = null;
      return true;
    },
  };
  return sub;
};
const reg = {
  pushManager: {
    getSubscription: async () => current,
    subscribe: async () => {
      if (refuse) throw new DOMException('no', 'NotAllowedError');
      current ??= subscription(`new-${++made}`);
      return current;
    },
  },
};
const permission = { permission: 'granted', requestPermission: async () => permission.permission };
vi.stubGlobal('navigator', {
  userAgent: 'test',
  serviceWorker: { ready: Promise.resolve(reg), getRegistration: async () => reg },
});
vi.stubGlobal('window', {
  addEventListener: () => {},
  PushManager: class {},
  Notification: class {},
});
vi.stubGlobal('Notification', permission);
vi.stubGlobal('document', { addEventListener: () => {}, visibilityState: 'visible' });

const {
  disablePush,
  enablePush,
  pushRunning,
  pushState,
  pushWanted,
  refreshPushState,
  startNotifications,
} = await import('./notify');
const ring = new KeyRing('sam');
ring.addPersonalKey({ version: 1, key: generateKey() });
const start = () =>
  startNotifications({
    ring,
    spaceId: 's',
    slot: 'a',
    userId: 'sam',
    partnerId: () => null,
    synced: async () => {},
    cursor: async () => 0,
  });

beforeEach(() => {
  kv.clear();
  told.length = 0;
  made = 0;
  current = null;
  refuse = false;
  permission.permission = 'granted';
  config = { key: KEY, subscribed: true, running: true, quiet: null };
  keepReminders.mockClear();
});

describe('a subscription that stopped', () => {
  it('stays off for someone who never turned it on, or turned it off', async () => {
    config = { ...config, subscribed: false };
    await start();
    expect([pushState.value, pushWanted.value, told.length]).toEqual(['off', false, 0]);
    await enablePush();
    expect(pushState.value).toBe('on');
    await disablePush();
    await refreshPushState();
    expect([pushState.value, pushWanted.value, current]).toEqual(['off', false, null]);
  });

  it('is made again when the browser lost it (as iPhones do)', async () => {
    kv.set('push-wanted', true).set('push-endpoint', 'gone');
    await start();
    expect([pushState.value, told]).toEqual(['on', ['new-1']]);
    await vi.waitFor(() => expect(keepReminders).toHaveBeenCalled());
  });

  it('is made again when the server dropped it: the old address won’t work', async () => {
    current = subscription('dead');
    kv.set('push-wanted', true).set('push-endpoint', 'dead');
    config = { ...config, subscribed: false };
    await start();
    expect([pushState.value, told]).toEqual(['on', ['new-1']]);
  });

  it('is made again when the server’s key changed', async () => {
    current = subscription('old-key', [9, 9, 9]);
    kv.set('push-wanted', true).set('push-endpoint', 'old-key');
    await start();
    expect(told).toEqual(['new-1']);
  });

  it('tells the server when the browser replaced it', async () => {
    current = subscription('replaced');
    kv.set('push-wanted', true).set('push-endpoint', 'before');
    await start();
    expect([pushState.value, told]).toEqual(['on', ['replaced']]);
  });

  it('knows it was on before versions that remember it', async () => {
    kv.set('push-endpoint', 'gone').set('reminders-sig', 'x');
    await start();
    expect([pushState.value, pushWanted.value]).toEqual(['on', true]);
  });

  it('says so when it can’t be made again, and a tap brings it back', async () => {
    kv.set('push-wanted', true).set('push-endpoint', 'gone');
    refuse = true;
    await start();
    expect([pushState.value, pushWanted.value]).toEqual(['lost', true]);
    refuse = false;
    await enablePush();
    expect(pushState.value).toBe('on');
  });

  it('says so when notifications were blocked since', async () => {
    kv.set('push-wanted', true).set('push-endpoint', 'x');
    permission.permission = 'denied';
    await start();
    expect([pushState.value, pushWanted.value]).toEqual(['denied', true]);
  });

  it('offline, goes by what this device knows', async () => {
    current = subscription('mine');
    kv.set('push-wanted', true).set('push-endpoint', 'mine');
    config = null;
    await start();
    expect(pushState.value).toBe('on');
  });

  it('passes on that reminders aren’t going out', async () => {
    config = { ...config, running: false };
    await start();
    expect(pushRunning.value).toBe(false);
  });
});
