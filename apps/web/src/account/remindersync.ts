// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Keeps the reminders on the server as they should be (ADR 0018): this
 * person's, from any of their devices, and the shared plans' ones of their
 * partner. Runs after each sync that changed something, and now and then to
 * see that the server still has them.
 *
 * The server compares keyed hashes, so nothing is uploaded that it already
 * has, and turns away a device that hasn't seen every change.
 */
import {
  fromBase64Url,
  type KeyRing,
  openReminderClock,
  type ReminderClock,
  reminderTagger,
  sealNotification,
  sealReminderClock,
  toBase64Url,
} from '@ours/core/crypto';
import type { Slot } from '../app/model';
import { store } from '../app/model';
import { hour12, zone } from '../app/select';
import { ApiError, api } from './api';
import { type ListName, type Planned, planList, planNudge } from './reminderplan';
import { heldForUpdate, needsNewKeys } from './sync';

export interface ReminderContext {
  ring: KeyRing;
  spaceId: string;
  slot: Slot;
  userId: string;
  partnerId: () => string | null;
  /** The last change from the server this device has stored. */
  cursor: () => Promise<number>;
  /** Resolves once this device has synced. */
  synced: () => Promise<void>;
}

interface SealedB64 {
  nonce: string;
  ciphertext: string;
}
/** What the server holds: a digest of each list, or null. */
interface Held {
  wanted: boolean;
  mine: Record<ListName, string | null>;
  partner: { shared: string | null; clock: SealedB64 & { key_version: number } } | null;
}

export interface Upload {
  to: 'me' | 'partner';
  list: ListName;
  digest: string;
  key_version: number;
  items: { uid: string; fire_at: number; expires_at: number; payload?: SealedB64 }[];
}

/** Part of every tag: raise it when the wording changes, so lists are made again. */
const VERSION = 1;
/** Ones whose time just passed are sent all the same (the server takes two minutes). */
const JUST_PASSED_MS = 90_000;
/** Ask the server again what it holds after this long. */
const TRUST_MS = 15 * 60_000;
const MAX_TITLE = 120;
const MAX_BODY = 400;

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const b64 = (s: { nonce: Uint8Array; ciphertext: Uint8Array }): SealedB64 => ({
  nonce: toBase64Url(s.nonce),
  ciphertext: toBase64Url(s.ciphertext),
});

type Who = Pick<ReminderContext, 'ring' | 'spaceId' | 'userId' | 'partnerId'>;

/**
 * A list ready to compare with the server's: its digest now, and its sealed
 * items when asked for. Mine are sealed with my personal key, shared plans or
 * not. My partner's (only ever the shared list) with the space key they hold.
 * Tags for the shared list use the space key either way, so both of us get
 * the same ones.
 */
export function listFor(
  c: Who,
  to: 'me' | 'partner',
  list: ListName,
  planned: readonly Planned[],
  extra: readonly (string | number)[] = [],
): { to: 'me' | 'partner'; digest: string; upload: (now?: number) => Upload } {
  if (to === 'partner' && list !== 'shared') throw new Error('Not theirs to see');
  const recipient = to === 'me' ? c.userId : c.partnerId();
  if (!recipient) throw new Error('No partner');
  const personal = c.ring.currentPersonalKey();
  const space = c.ring.currentSpaceKey(c.spaceId);
  const tag = reminderTagger((list === 'private' ? personal : space).key, c.spaceId, recipient);
  const items = planned.map((p) => ({
    p,
    uid: tag([VERSION, p.record_id ?? '', p.fire_at, p.expires_at, p.title, p.body]),
  }));
  const digest = tag([VERSION, 'list', list, ...extra, ...items.map((i) => i.uid)]);
  const scope = to === 'me' ? 'user' : 'space';
  const key = to === 'me' ? personal : space;
  return {
    to,
    digest,
    upload: (now = Date.now()) => ({
      to,
      list,
      digest,
      key_version: key.version,
      items: items.map(({ p, uid }) => ({
        uid,
        fire_at: p.fire_at,
        expires_at: p.expires_at,
        ...(p.fire_at > now - JUST_PASSED_MS
          ? {
              payload: b64(
                sealNotification(key.key, { space_id: c.spaceId, scope, recipient }, key.version, {
                  title: truncate(p.title, MAX_TITLE),
                  body: truncate(p.body, MAX_BODY),
                  ...(p.record_id ? { record_id: p.record_id } : {}),
                  kind: 'reminder',
                  not_before: p.fire_at,
                  ttl_ms: p.expires_at - p.fire_at,
                }),
              ),
            }
          : {}),
      })),
    }),
  };
}

/** What the server has, and when it said so. */
let held: { value: Held; at: number; spaceId: string } | null = null;
/** What the lists were last made from: nothing to do while it's the same. */
let done: { from: unknown; day: number; held: Held } | null = null;

/** Ask the server afresh: this device subscribed, or the keys changed. */
export function askAgain(): void {
  held = null;
  done = null;
}

async function whatServerHas(c: ReminderContext): Promise<Held> {
  if (held && held.spaceId === c.spaceId && Date.now() - held.at < TRUST_MS) return held.value;
  const value = await api<Held>(`/push/reminders?space_id=${encodeURIComponent(c.spaceId)}`);
  held = { value, at: Date.now(), spaceId: c.spaceId };
  return value;
}

function partnersClock(c: ReminderContext, sealed: SealedB64 & { key_version: number }) {
  const owner = c.partnerId();
  if (!owner) return null;
  try {
    return openReminderClock(
      c.ring.spaceKey(c.spaceId, sealed.key_version),
      { space_id: c.spaceId, owner },
      sealed.key_version,
      { nonce: fromBase64Url(sealed.nonce), ciphertext: fromBase64Url(sealed.ciphertext) },
    );
  } catch {
    // Under keys I don't have, or it isn't theirs: their own device manages.
    return null;
  }
}

/** One pass: compares, and uploads what differs. */
async function pass(c: ReminderContext): Promise<void> {
  const server = await whatServerHas(c);
  const from = store.value;
  const now = Date.now();
  const day = Math.floor(now / 86_400_000);
  if (done?.from === from && done.day === day && done.held === server) return;
  const cursor = await c.cursor();
  const lists: ReturnType<typeof listFor>[] = [];
  let clock: { key_version: number; payload: SealedB64 } | undefined;
  // This version of the app can't read everything (a newer one wrote it), or
  // the keys: a list that's there was made by a device that could.
  const partial = heldForUpdate.value || needsNewKeys.value;
  const differs = (l: ReturnType<typeof listFor>, there: string | null) =>
    l.digest !== there && !(partial && there);

  if (server.wanted) {
    const mine: ReminderClock = { tz: zone, h12: hour12 };
    const shared = planList('shared', c.slot, mine, now);
    const own = planList('private', c.slot, mine, now);
    if (shared.length || own.length) own.push(planNudge(mine, now));
    const space = c.ring.currentSpaceKey(c.spaceId);
    const extra = [mine.tz, mine.h12 ? 1 : 0, space.version];
    const p = listFor(c, 'me', 'private', own, extra);
    if (differs(p, server.mine.private)) {
      lists.push(p);
      clock = {
        key_version: space.version,
        payload: b64(
          sealReminderClock(
            space.key,
            { space_id: c.spaceId, owner: c.userId },
            space.version,
            mine,
          ),
        ),
      };
    }
    const s = listFor(c, 'me', 'shared', shared);
    if (differs(s, server.mine.shared)) lists.push(s);
  }
  if (server.partner && !partial) {
    const theirs = partnersClock(c, server.partner.clock);
    if (theirs) {
      const planned = planList('shared', c.slot === 'a' ? 'b' : 'a', theirs, now);
      const l = listFor(c, 'partner', 'shared', planned);
      if (differs(l, server.partner.shared)) lists.push(l);
    }
  }
  if (lists.some((l) => l.to === 'partner') && now - (held?.at ?? 0) > 60_000) {
    // Before writing for my partner: they may have changed their clock since.
    held = null;
    return pass(c);
  }
  if (lists.length) {
    const uploads = lists.map((l) => l.upload(now));
    await api('/push/reminders', {
      method: 'PUT',
      timeout: 60_000,
      body: { space_id: c.spaceId, cursor, lists: uploads, ...(clock ? { clock } : {}) },
    });
    for (const u of uploads) {
      if (u.to === 'me') server.mine[u.list] = u.digest;
      else if (server.partner) server.partner.shared = u.digest;
    }
  }
  done = { from, day, held: server };
}

/**
 * Makes the server's lists right. Throws if it couldn't be reached or is
 * busy (worth trying again); an answer that won't change is left at that.
 */
export async function keepReminders(c: ReminderContext): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      await pass(c);
      return;
    } catch (err) {
      done = null;
      const code = err instanceof ApiError ? err.code : null;
      if (tries < 3 && code === 'behind') {
        // Something changed meanwhile: get it, and plan again.
        await c.synced();
        continue;
      }
      if (tries < 3 && code === 'not_wanted') {
        held = null;
        continue;
      }
      held = null;
      if (
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 429 &&
        code !== 'behind'
      )
        return;
      throw err;
    }
  }
}
