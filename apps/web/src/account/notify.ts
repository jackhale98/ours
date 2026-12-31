// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Notifications for a signed-in account (phase 5, ADR 0010).
 *
 * - This device subscribes with its browser push service; the Worker learns
 *   the push address and keys for it, nothing else.
 * - Telling the partner about a proposal or an answer: the text is sealed
 *   here with the space key for the partner's user id (core
 *   sealNotification) and sent after the record itself has synced, so a tap
 *   always finds the plan.
 * - Reminders are planned and uploaded by account/remindersync.ts (ADR 0018);
 *   this module says when.
 * - A subscription can go missing: iPhones drop them now and then, and push
 *   services expire them. If this person had notifications on here, the app
 *   makes a new one by itself, and says so on screen if it can't.
 */
import {
  type KeyRing,
  type NotificationInput,
  sealNotification,
  toBase64Url,
} from '@ours/core/crypto';
import { signal } from '@preact/signals';
import { nameOf, type Slot, store } from '../app/model';
import { zone } from '../app/select';
import { API_URL } from '../config';
import { ApiError, api } from './api';
import { kvGet, kvSet, withDb } from './db';

export type PushState =
  | 'unsupported' // this browser has no Web Push
  | 'needs-install' // iPhone/iPad: only after adding to the Home Screen
  | 'unavailable' // this server has no push keys configured
  | 'denied' // the person blocked notifications for this site
  | 'lost' // they were on, stopped, and couldn't be turned back on without a tap
  | 'off'
  | 'on';

export interface QuietHours {
  start: number; // minutes after midnight
  end: number;
}

export const pushState = signal<PushState>('off');
export const quietHours = signal<QuietHours | null>(null);
/** This person wants notifications on this device (whether or not they work). */
export const pushWanted = signal(false);
/** False when the server says notifications have stopped going out, for everyone. */
export const pushRunning = signal(true);
/** Reminders for what's on screen haven't reached the server yet. */
export const remindersPending = signal(false);

interface Context {
  ring: KeyRing;
  spaceId: string;
  slot: Slot;
  userId: string;
  /** The partner's user id, once they have joined. */
  partnerId: () => string | null;
  /** Resolves once local changes have reached the server. */
  synced: () => Promise<void>;
  /** The last change from the server this device has stored. */
  cursor: () => Promise<number>;
}
let ctx: Context | null = null;
let vapidKey: string | null = null;

function isIos(): boolean {
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}
function standalone(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}
function supported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

/** When the server was last asked about this device's subscription (0: it couldn't be). */
let askedAt = 0;
const ASK_EVERY_MS = 10 * 60_000;
/** Back online or in front: see that notifications still work here. */
function catchUp(): void {
  if (!ctx) return;
  if (document.visibilityState !== 'visible') {
    // Put away with something still on its way: phones stop apps soon after.
    if (remindersPending.value) remindersAfterSync();
    return;
  }
  if (Date.now() - askedAt > ASK_EVERY_MS || pushState.value === 'lost') void refreshPushState();
}
let watching = false;

/** Called by the session once sync is running. */
export async function startNotifications(next: Context): Promise<void> {
  ctx = next;
  askedAt = 0;
  if (!watching) {
    watching = true;
    window.addEventListener('online', catchUp);
    document.addEventListener('visibilitychange', catchUp);
  }
  remindersAfterSync();
  await refreshPushState();
}

/** Stops this browser receiving pushes, without asking the server (e.g. after a 401). */
export async function unsubscribeLocally(): Promise<void> {
  const sub = await (await registration())?.pushManager.getSubscription();
  await sub?.unsubscribe().catch(() => false);
}

export function stopNotifications(): void {
  ctx = null;
  clearTimeout(retryTimer);
  pushState.value = 'off';
  pushWanted.value = false;
  pushRunning.value = true;
  remindersPending.value = false;
  quietHours.value = null;
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  return (await navigator.serviceWorker.getRegistration()) ?? null;
}

/** Whether this person turned notifications on here, and hasn't turned them off. */
async function wanted(): Promise<boolean> {
  const said = await kvGet<boolean>('push-wanted');
  if (said !== undefined) return said;
  // Before this was kept: turning them off cleared the second of these.
  const was =
    !!(await kvGet('push-endpoint')) && typeof (await kvGet('reminders-sig')) === 'string';
  if (was) await want(true);
  return was;
}
async function want(on: boolean): Promise<void> {
  pushWanted.value = on;
  await kvSet('push-wanted', on);
}

const sameKey = (sub: PushSubscription, key: string) => {
  const made = sub.options?.applicationServerKey;
  return !made || toBase64Url(new Uint8Array(made)) === key;
};

/** The service worker, once it runs. It may never (a blocked or failed install). */
function ready(): Promise<ServiceWorkerRegistration> {
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, fail) =>
      setTimeout(
        () => fail(new Error('Notifications aren’t ready yet. Reload Ours and try again.')),
        10_000,
      ),
    ),
  ]);
}

let refreshing: Promise<void> | null = null;
/** Finds out whether notifications work on this device, and repairs them if they should. */
export function refreshPushState(): Promise<void> {
  refreshing ??= checkPush().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function checkPush(): Promise<void> {
  if (!supported()) {
    pushState.value = isIos() && !standalone() ? 'needs-install' : 'unsupported';
    return;
  }
  const on = await wanted().catch(() => false);
  pushWanted.value = on;
  const granted = () => Notification.permission === 'granted';
  try {
    const cfg = await api<{
      key: string | null;
      subscribed: boolean;
      running?: boolean;
      quiet: { start: number; end: number; tz: string } | null;
    }>('/push/config');
    askedAt = Date.now();
    vapidKey = cfg.key;
    pushRunning.value = cfg.running !== false;
    quietHours.value = cfg.quiet ? { start: cfg.quiet.start, end: cfg.quiet.end } : null;
    if (!cfg.key) {
      pushState.value = 'unavailable';
      return;
    }
    if (Notification.permission === 'denied') {
      pushState.value = 'denied';
      return;
    }
    const reg = await registration();
    const sub = await reg?.pushManager.getSubscription();
    if (!on && !(sub && granted() && cfg.subscribed)) {
      pushState.value = 'off';
      return;
    }
    if (!on) await want(true);
    const told = sub && (await kvGet('push-endpoint')) === sub.endpoint;
    if (sub && granted() && sameKey(sub, cfg.key)) {
      if (told && cfg.subscribed) {
        pushState.value = 'on';
        return;
      }
      // The browser renewed or replaced it: tell the server.
      if (!told) return await sendSubscription(sub);
      // The server had this one and dropped it: the push service said it's
      // gone, whatever the browser thinks. Only a new one will do.
    }
    if (!granted()) {
      pushState.value = 'lost';
      return;
    }
    await sub?.unsubscribe().catch(() => false);
    try {
      await sendSubscription(await subscribe(cfg.key));
    } catch (err) {
      pushState.value = 'lost';
      if (err instanceof ApiError) askedAt = 0;
    }
  } catch {
    // Offline: what this device can tell by itself. The server is asked once
    // it can be.
    askedAt = 0;
    if (Notification.permission === 'denied') {
      pushState.value = 'denied';
      return;
    }
    const sub = await (await registration())?.pushManager.getSubscription().catch(() => null);
    const known = sub && (await kvGet('push-endpoint').catch(() => undefined)) === sub.endpoint;
    pushState.value = known && granted() ? 'on' : on ? 'lost' : 'off';
  }
}

async function subscribe(key: string): Promise<PushSubscription> {
  return (await ready()).pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(key),
  });
}

async function sendSubscription(sub: PushSubscription): Promise<void> {
  const json = sub.toJSON();
  await api('/push/subscription', {
    method: 'PUT',
    body: { endpoint: sub.endpoint, p256dh: json.keys?.p256dh, auth: json.keys?.auth },
  });
  await kvSet('push-endpoint', sub.endpoint);
  // For the service worker, should the browser replace it while the app is closed.
  await kvSet('push-renew', { api: API_URL, key: vapidKey });
  pushState.value = 'on';
  (await reminders()).askAgain();
  remindersAfterSync(true);
}

function keyBytes(b64: string): Uint8Array<ArrayBuffer> {
  const s = b64.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

/** Asks permission (must follow a tap) and subscribes this device. */
export async function enablePush(): Promise<void> {
  if (!vapidKey) await refreshPushState();
  if (!vapidKey)
    throw new Error(
      askedAt
        ? 'Notifications aren’t set up on this server.'
        : 'Couldn’t reach Ours. Check your connection and try again.',
    );
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    pushState.value =
      permission === 'denied' ? 'denied' : pushState.value === 'lost' ? 'lost' : 'off';
    throw new Error(
      permission === 'denied'
        ? 'Notifications are blocked for this site. Allow them in your browser settings.'
        : 'Notifications were not allowed.',
    );
  }
  let sub = await (await ready()).pushManager.getSubscription();
  // One made with another server key, or that stopped working, can't be used again.
  if (sub && (!sameKey(sub, vapidKey) || pushState.value === 'lost')) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await subscribe(vapidKey);
  await sendSubscription(sub);
  await want(true);
}

export async function disablePush(): Promise<void> {
  await want(false);
  const sub = await (await registration())?.pushManager.getSubscription();
  await sub?.unsubscribe().catch(() => false);
  // Reminders stay while another of this person's devices wants them.
  await api('/push/subscription', { method: 'DELETE' }).catch(() => undefined);
  pushState.value = 'off';
  (await reminders()).askAgain();
}

export async function setQuietHours(q: QuietHours | null): Promise<void> {
  await api('/push/quiet', { method: 'PUT', body: q ? { ...q, tz: zone } : null });
  quietHours.value = q;
}

/* ---------- sending ---------- */

/**
 * Seals a message for my partner, or a test for my own devices, with the space
 * key. The recipient's user id is bound in.
 */
function sealFor(input: NotificationInput, recipient: 'partner' | 'me') {
  const c = ctx;
  if (!c) return null;
  const to = recipient === 'partner' ? c.partnerId() : c.userId;
  if (!to) return null;
  const key = c.ring.currentSpaceKey(c.spaceId);
  const s = sealNotification(
    key.key,
    { space_id: c.spaceId, scope: 'space', recipient: to },
    key.version,
    input,
  );
  return {
    key_version: key.version,
    payload: { nonce: toBase64Url(s.nonce), ciphertext: toBase64Url(s.ciphertext) },
  };
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A sealed notification waiting for what it's about to sync, and for a connection. */
interface Waiting {
  id: string;
  space_id: string;
  /** The record it's about: never announced before it can be opened. */
  about: string | null;
  expires: number;
  sealed: NonNullable<ReturnType<typeof sealFor>>;
}
const WAITING = 'notices';
const MAX_WAITING = 20;
const NOTICE_TTL_MS = 86_400_000;

async function changeWaiting(fn: (list: Waiting[]) => Waiting[]): Promise<void> {
  await withDb(async (d) => {
    const tx = d.transaction('kv', 'readwrite');
    const list = ((await tx.store.get(WAITING)) as Waiting[] | undefined) ?? [];
    await tx.store.put(fn(list), WAITING);
    await tx.done;
  });
}

/**
 * Sends the notifications that are waiting. One that can't go now (offline,
 * the server is busy, its record hasn't synced) stays for the next sync, for
 * up to a day.
 */
export async function flushNotices(): Promise<void> {
  const c = ctx;
  if (!c) return;
  const send = async () => {
    for (const n of (await kvGet<Waiting[]>(WAITING)) ?? []) {
      const left = n.expires - Date.now();
      const { about } = n;
      if (n.space_id === c.spaceId && left > 60_000) {
        if (about && (await withDb((d) => d.get('outbox', about)))) continue;
        try {
          await api('/push/notify', {
            body: {
              space_id: c.spaceId,
              to: 'partner',
              ttl_seconds: Math.floor(left / 1000),
              ...n.sealed,
            },
          });
        } catch (err) {
          const later =
            !(err instanceof ApiError) ||
            err.status === 0 ||
            err.status === 429 ||
            err.status >= 500;
          if (later) return;
          // A clear "no" (the keys changed since): "New from …" still tells them.
        }
      }
      await changeWaiting((list) => list.filter((x) => x.id !== n.id));
    }
  };
  try {
    // One window at a time, or it would arrive twice.
    if (navigator.locks) await navigator.locks.request('ours-notices', send);
    else await send();
  } catch {
    // Signing out, or storage closed: tried again after the next sync.
  }
}

/**
 * Tells the partner's devices, once local changes have synced. Offline, it
 * waits on this device, sealed. With nobody subscribed nothing shows, and the
 * change is under "New from …" when they open the app.
 */
export function notifyPartner(input: NotificationInput): void {
  const c = ctx;
  if (!c) return;
  const sealed = sealFor(
    { ...input, title: truncate(input.title, 120), body: truncate(input.body, 400) },
    'partner',
  );
  if (!sealed) return;
  void changeWaiting((list) => [
    ...list.slice(1 - MAX_WAITING),
    {
      id: crypto.randomUUID(),
      space_id: c.spaceId,
      about: input.record_id ?? null,
      expires: Date.now() + NOTICE_TTL_MS,
      sealed,
    },
  ])
    .then(() => c.synced())
    .then(flushNotices)
    .catch(() => undefined);
}

/** Sends a test notification to this person's own devices. */
export async function sendTest(): Promise<void> {
  if (!ctx) return;
  const sealed = sealFor(
    {
      title: 'Notifications are on',
      body: `This is how ${nameOf(ctx.slot === 'a' ? 'b' : 'a')}’s plans and your reminders will look.`,
      kind: 'test',
    },
    'me',
  );
  if (!sealed) return;
  try {
    const { queued } = await api<{ queued: number }>('/push/notify', {
      body: { space_id: ctx.spaceId, to: 'me', ...sealed },
    });
    if (!queued) {
      // It may just have found out that the subscription is gone.
      askedAt = 0;
      await refreshPushState();
      throw new Error('The test didn’t go out. Try again in a minute.');
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 429)
      throw new Error('That’s a lot of tests. Try again later.');
    throw err;
  }
}

/* ---------- reminders ---------- */

/** Loaded on its own, once the app is up. */
const reminders = () => import('./remindersync');

/** The records the server's reminders were last made right for. */
let settledFor: unknown = null;
let running: Promise<void> | null = null;
let again = false;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const RETRY_MS = [5_000, 15_000, 60_000, 300_000];

/**
 * After a sync: sees that the server has the right reminders, for this person
 * and for the plans they share. Until then the app says it's still syncing.
 */
export function remindersAfterSync(force = false): void {
  if (!ctx) return;
  if (force || store.peek() !== settledFor) remindersPending.value = true;
  if (running) {
    again = true;
    return;
  }
  clearTimeout(retryTimer);
  running = (async () => {
    try {
      do {
        again = false;
        const c = ctx;
        if (!c) return;
        const from = store.peek();
        await (await reminders()).keepReminders(c);
        settledFor = from;
      } while (again);
      failures = 0;
      remindersPending.value = store.peek() !== settledFor;
    } catch {
      // Offline, or the server is busy. The next sync tries again, and so does this.
      const wait = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)];
      retryTimer = setTimeout(() => remindersAfterSync(), wait);
    } finally {
      running = null;
    }
  })();
}

/** After a key rotation the server dropped the old ones: upload them again (review 0005, L2). */
export async function forgetReminders(): Promise<void> {
  settledFor = null;
  (await reminders()).askAgain();
}
