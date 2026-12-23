// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What arrived from the partner that this person hasn't seen yet, for "New
 * from Alex" (app/news.ts).
 *
 * It goes by what reached this device, not by when it was written: a change
 * the partner made offline yesterday, or with a clock that's wrong, is still
 * new when it gets here. Re-encrypting records after a change of keys isn't
 * news, because their content is as old as before.
 *
 * Only ids and times are kept in the open. A removed plan is no longer among
 * the records, so its name is kept sealed with this person's own key, for a
 * week.
 */
import {
  fromBase64Url,
  type KeyRing,
  openNotification,
  sealNotification,
  toBase64Url,
} from '@ours/core/crypto';
import type { DecodedRecord, Envelope, EnvelopeInput } from '@ours/core/schema';
import { expand } from '@ours/core/time';
import { signal } from '@preact/signals';
import { planWhen, zone } from '../app/select';
import { kvGet, kvSet } from './db';

/** A shared plan the partner removed, as it was. */
export interface Gone {
  id: string;
  title: string;
  when: string;
  at: number;
}

/** Record id → when it reached this device. Null until the first sync here is complete. */
export const arrived = signal<Readonly<Record<string, number>> | null>(null);
export const gone = signal<readonly Gone[]>([]);

const KEY = 'ours-arrived';
/** Before arrivals were kept: the time "Got it" was last tapped. */
const OLD_KEY = 'ours-seen-at';
const GONE_KEY = 'gone';
const MAX = 500;
const MAX_GONE = 20;
const WEEK = 7 * 86_400_000;
const YEAR = 366 * 86_400_000;

interface SealedGone {
  id: string;
  at: number;
  key_version: number;
  nonce: string;
  ciphertext: string;
}

interface Who {
  ring: KeyRing;
  spaceId: string;
  userId: string;
}

/** One version of a record that a sync brought in. */
export interface Arriving {
  id: string;
  envelope: Envelope | EnvelopeInput;
  rec: DecodedRecord;
}

function read(): Record<string, number> | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function keep(next: Record<string, number>): void {
  const ids = Object.entries(next)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX);
  arrived.value = Object.fromEntries(ids);
  try {
    localStorage.setItem(KEY, JSON.stringify(arrived.value));
  } catch {
    // Storage blocked: remembered until the app closes.
  }
}

const target = (who: Who) =>
  ({ space_id: who.spaceId, scope: 'user', recipient: who.userId }) as const;

let watching = false;

/** Reads what's waiting to be seen. `partners`: the partner's records, for devices from before this. */
export async function loadArrivals(
  who: Who,
  partners: () => { id: string; updated_at: number }[],
): Promise<void> {
  if (!watching && typeof window !== 'undefined') {
    watching = true;
    // Another window saw it, or noted something new.
    window.addEventListener('storage', (e) => {
      if (e.key === KEY && e.newValue) arrived.value = read();
    });
  }
  const kept = read();
  if (kept) arrived.value = kept;
  else {
    const seen = Number(localStorage.getItem(OLD_KEY));
    if (seen > 0)
      keep(
        Object.fromEntries(
          partners()
            .filter((r) => r.updated_at > seen)
            .map((r) => [r.id, r.updated_at]),
        ),
      );
    else arrived.value = null;
  }
  gone.value = ((await kvGet<SealedGone[]>(GONE_KEY)) ?? []).flatMap((g): Gone[] => {
    try {
      const o = openNotification(
        who.ring.personalKey(g.key_version),
        target(who),
        g.key_version,
        { nonce: fromBase64Url(g.nonce), ciphertext: fromBase64Url(g.ciphertext) },
        Date.now(),
        () => false,
      );
      return o.status === 'show'
        ? [{ id: g.id, title: o.body.title, when: o.body.body, at: g.at }]
        : [];
    } catch {
      return [];
    }
  });
}

/** This device has everything now: what comes from here on is new. */
export function startArrivals(): void {
  if (!arrived.value) keep({});
}

/** Notes what a sync brought in. `before`: what this device had of a record. */
export async function noteArrivals(
  who: Who,
  incoming: readonly Arriving[],
  before: (id: string) => DecodedRecord | undefined,
  now = Date.now(),
): Promise<void> {
  if (!arrived.value) return;
  const next: Record<string, number> = { ...arrived.value };
  const removed: { id: string; title: string; when: string }[] = [];
  let changed = false;
  for (const { id, envelope, rec } of incoming) {
    if (!('updated_by' in envelope) || envelope.updated_by === who.userId) continue;
    const had = before(id);
    if (had?.updated_at === rec.updated_at) continue;
    if (!rec.deleted) {
      next[id] = now;
      changed = true;
      continue;
    }
    if (next[id] !== undefined) {
      delete next[id];
      changed = true;
    }
    if (!had || had.deleted || had.kind !== 'event') continue;
    const d = had.data;
    if (d.privacy !== 'full' || d.status === 'declined') continue;
    // One that was over anyway is only tidying up.
    if (!expand(d, now, now + YEAR, zone).length) continue;
    removed.push({ id, title: d.title, when: planWhen(d) });
  }
  if (changed) keep(next);
  if (!removed.length) return;
  gone.value = [...removed.map((r) => ({ ...r, at: now })), ...gone.value].slice(0, MAX_GONE);
  const key = who.ring.currentPersonalKey();
  const sealed = removed.map((r): SealedGone => {
    const s = sealNotification(
      key.key,
      target(who),
      key.version,
      { title: r.title.slice(0, 120), body: r.when.slice(0, 400), ttl_ms: WEEK },
      now,
    );
    return {
      id: r.id,
      at: now,
      key_version: key.version,
      nonce: toBase64Url(s.nonce),
      ciphertext: toBase64Url(s.ciphertext),
    };
  });
  const old = (await kvGet<SealedGone[]>(GONE_KEY)) ?? [];
  await kvSet(GONE_KEY, [...sealed, ...old].slice(0, MAX_GONE));
}

/** "Got it". */
export function clearArrivals(): void {
  if (arrived.value) keep({});
  gone.value = [];
  void kvSet(GONE_KEY, []).catch(() => {});
}
