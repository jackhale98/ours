// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference lib="webworker" />
/**
 * Service worker.
 *
 * Offline: precaches the app shell (HTML, JS, CSS, fonts, icons) so Ours
 * opens instantly and without a network. It never caches API responses or
 * anything containing user data, which lives only in the encrypted IndexedDB
 * store.
 *
 * Notifications: the push message holds a payload sealed with the space key.
 * This worker opens it with the key ring on this device, checks its
 * authenticated time window and replay id, and only then shows it.
 */
import {
  CryptoError,
  fromBase64Url,
  type NotificationBody,
  openNotification,
} from '@ours/core/crypto';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { kvGet, kvSet } from './account/db';
import { loadRing } from './account/keystore';
import { reminderText } from './account/latetext';

declare const self: ServiceWorkerGlobalScope;

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

// "Add to my calendar" on iPhone and iPad: the page leaves one calendar file
// in a cache under a random name and opens it here; it is served once and
// deleted, and never touches the network (app/addtocal.tsx).
const ADD_EVENT_CACHE = 'ours-add-event';
registerRoute(
  ({ url }) => url.origin === self.location.origin && /\/add-event\/\d+\.ics$/.test(url.pathname),
  async ({ request }) => {
    const cache = await caches.open(ADD_EVENT_CACHE);
    const found = await cache.match(request.url);
    await cache.delete(request.url);
    return (
      found ?? new Response('This link has expired. Try again from the plan.', { status: 404 })
    );
  },
);
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.delete(ADD_EVENT_CACHE));
});

// Navigations to the app (any hash route) are served from the cached shell.
// The invite page and legal pages are their own precached HTML files.
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('index.html'), {
    denylist: [/\/join\//, /\/legal\//, /\/add-event\//],
  }),
);

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') void self.skipWaiting();
});

/* ---------- push ---------- */

interface Wrapper {
  v: 1;
  s: string; // space id
  k: number; // key version
  c: 's' | 'u'; // sealed with the space key, or this person's own key
  p: string; // nonce || ciphertext, base64url
  r?: 1; // a reminder: all a device that can't open it can say
}

const ICON = new URL('icon-192.png', self.registration.scope).href;

function parseWrapper(data: PushMessageData | null): Wrapper | null {
  try {
    const w = data?.json() as Partial<Wrapper> | undefined;
    if (
      w?.v === 1 &&
      typeof w.s === 'string' &&
      typeof w.k === 'number' &&
      (w.c === 's' || w.c === 'u') &&
      typeof w.p === 'string'
    )
      return w as Wrapper;
  } catch {
    // fall through
  }
  return null;
}

/** Ids shown recently, kept until their payload expires: drops replays. */
async function seenIds(now: number): Promise<Record<string, number>> {
  const all = (await kvGet<Record<string, number>>('seen-nids')) ?? {};
  for (const [id, expires] of Object.entries(all)) if (expires < now) delete all[id];
  return all;
}

async function tellClients(): Promise<void> {
  const clients = await self.clients.matchAll({ type: 'window' });
  for (const c of clients) c.postMessage({ type: 'ours-sync' });
}

/**
 * Why the last notification was shown in full or not, kept on this device
 * only (a reason code, never content), for Settings → Notifications.
 */
type PushOutcome =
  | 'shown'
  | 'no-payload'
  | 'no-keys'
  | 'keys-unreadable'
  | 'key-missing'
  | 'not-authentic'
  | 'early'
  | 'expired'
  | 'duplicate';
async function note(outcome: PushOutcome): Promise<void> {
  await kvSet('push-last', { at: Date.now(), outcome }).catch(() => {});
}

/** Browsers require a visible notification for every push; say as little as possible. */
async function showGeneric(reminder: boolean): Promise<void> {
  await self.registration.showNotification('Ours', {
    body: reminder
      ? 'You have a reminder. Open Ours to see it.'
      : 'Something changed. Open Ours to see it.',
    icon: ICON,
    tag: reminder ? 'ours-reminder' : 'ours-generic',
    // The one before it may still be there: alert again all the same.
    renotify: true,
  } as NotificationOptions);
}

/**
 * Storage in the background can fail for a moment, or never answer (WebKit).
 * Tried a few times; and whatever happens, something is shown.
 */
async function loadKeys() {
  for (let i = 0; ; i++) {
    try {
      return await loadRing();
    } catch (err) {
      if (i >= 3) throw err;
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
}
const OPEN_WITHIN_MS = 8_000;

/** Serialises updates to the replay list across concurrent pushes. */
async function withSeenLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (self.navigator as Navigator & { locks?: LockManager }).locks;
  return locks ? locks.request('ours-seen-nids', fn) : fn();
}

type Opened = { body: NotificationBody } | { why: Exclude<PushOutcome, 'shown'> };

async function openPush(wrapper: Wrapper, now: number): Promise<Opened> {
  let ring: Awaited<ReturnType<typeof loadRing>>;
  try {
    ring = await loadKeys();
  } catch {
    // Some browsers can't read the stored device key from here (WebKit).
    return { why: 'keys-unreadable' };
  }
  // Signed out, or keys not on this device yet.
  if (!ring) return { why: 'no-keys' };
  let key: Uint8Array;
  try {
    key = wrapper.c === 'u' ? ring.personalKey(wrapper.k) : ring.spaceKey(wrapper.s, wrapper.k);
  } catch {
    return { why: 'key-missing' };
  }
  const target = {
    space_id: wrapper.s,
    scope: wrapper.c === 'u' ? ('user' as const) : ('space' as const),
    // Bound to this person: a payload meant for someone else fails to open.
    recipient: ring.userId,
  };
  return withSeenLock(async () => {
    // Without the list a replay would show the same text again, in the same
    // place: better than not showing a reminder.
    const seen = await seenIds(now).catch(() => ({}) as Record<string, number>);
    let opened: ReturnType<typeof openNotification>;
    try {
      const bytes = fromBase64Url(wrapper.p);
      opened = openNotification(
        key,
        target,
        wrapper.k,
        { nonce: bytes.subarray(0, 24), ciphertext: bytes.subarray(24) },
        now,
        (nid) => nid in seen,
      );
    } catch (err) {
      if (!(err instanceof CryptoError)) throw err;
      return { why: 'not-authentic' }; // Or not for this person.
    }
    if (opened.status !== 'show') return { why: opened.status };
    seen[opened.body.nid] = opened.body.expires_at;
    await kvSet('seen-nids', seen).catch(() => {});
    return { body: opened.body };
  });
}

async function handlePush(data: PushMessageData | null): Promise<void> {
  const now = Date.now();
  const wrapper = parseWrapper(data);
  const result: Opened = wrapper
    ? await Promise.race([
        openPush(wrapper, now).catch((): Opened => ({ why: 'keys-unreadable' })),
        new Promise<Opened>((r) => setTimeout(() => r({ why: 'keys-unreadable' }), OPEN_WITHIN_MS)),
      ])
    : { why: 'no-payload' };
  if ('why' in result) {
    // Not readable here, early, expired, replayed or not authentic: never
    // show its claimed text, but don't leave the push silent (browsers
    // penalise that).
    await showGeneric(wrapper?.r === 1);
  } else {
    const { body: shown } = result;
    await self.registration.showNotification(shown.title, {
      body:
        shown.kind === 'reminder' ? reminderText(shown.body, now - shown.not_before) : shown.body,
      icon: ICON,
      tag: shown.nid,
      data: { record_id: shown.record_id ?? null, kind: shown.kind ?? null },
      // Actions show on Chrome, Edge and Android; elsewhere a tap opens the plan.
      ...(shown.kind === 'proposal'
        ? {
            actions: [
              { action: 'yes', title: 'Yes, add it' },
              { action: 'open', title: 'Open' },
            ],
          }
        : {}),
    } as NotificationOptions);
  }
  // Shown first: storage may be what's stuck.
  await note('why' in result ? result.why : 'shown');
  await tellClients();
}

self.addEventListener('push', (event) => {
  event.waitUntil(handlePush(event.data));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification.data ?? {}) as { record_id?: string | null; kind?: string };
  const id = data.record_id && /^[A-Za-z0-9-]{1,64}$/.test(data.record_id) ? data.record_id : null;
  const hash = id ? `#plan&open=${id}` : '#plan';
  const url = new URL(hash, self.registration.scope).href;
  event.waitUntil(
    (async () => {
      // "Yes" is passed to the app out of band, so no link can accept a plan.
      if (event.action === 'yes' && id) await kvSet('pending-accept', { id, at: Date.now() });
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = clients.find((c) => c.url.startsWith(self.registration.scope));
      if (existing) {
        await existing.focus();
        await existing.navigate(url).catch(() => existing.postMessage({ type: 'ours-open', hash }));
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});

/**
 * The browser replaced the subscription (after it expired, say): make a new
 * one if it didn't, and tell the server, without waiting for the app to be
 * opened. Not every browser says so, and this can fail: the app checks again
 * when it opens (account/notify.ts).
 */
async function renewSubscription(fresh: PushSubscription | null): Promise<void> {
  const [wanted, renew, session] = await Promise.all([
    kvGet<boolean>('push-wanted'),
    kvGet<{ api: string; key: string | null }>('push-renew'),
    kvGet<{ token: string }>('session'),
  ]);
  if (!wanted || !renew?.key || !session?.token) return;
  const sub =
    fresh ??
    (await self.registration.pushManager.getSubscription()) ??
    (await self.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: Uint8Array.from(fromBase64Url(renew.key)),
    }));
  const { keys } = sub.toJSON();
  const res = await fetch(`${renew.api.replace(/\/$/, '')}/push/subscription`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ endpoint: sub.endpoint, p256dh: keys?.p256dh, auth: keys?.auth }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.ok) await kvSet('push-endpoint', sub.endpoint);
}

self.addEventListener('pushsubscriptionchange', (event) => {
  const e = event as ExtendableEvent & { newSubscription?: PushSubscription | null };
  e.waitUntil(renewSubscription(e.newSubscription ?? null).catch(() => undefined));
});
