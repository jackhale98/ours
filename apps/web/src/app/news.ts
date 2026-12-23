// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What the partner changed since this device last looked: shown when the
 * app opens, so a notification that could only say "Something changed"
 * (or none at all) still leads to what it was. Worked out on the device from
 * the synced records and what has arrived since (account/arrivals.ts), all
 * of which stays on this device. The demo has no syncing: it goes by time.
 */
import { computed, signal } from '@preact/signals';
import { arrived, clearArrivals, gone } from '../account/arrivals';
import { allLists, itemsOf } from './lists';
import { byKind, type Entry, findEntry, mode, other, viewer } from './model';
import { type Hit, nextTime } from './search';
import { changeText, now } from './select';

const KEY = 'ours-seen-at';

function load(): number {
  try {
    const v = Number(localStorage.getItem(KEY));
    if (Number.isFinite(v) && v > 0) return v;
    // First time on this device: start from now, not from everything.
    const t = Date.now();
    localStorage.setItem(KEY, String(t));
    return t;
  } catch {
    return Date.now();
  }
}

export const seenAt = signal<number>(load());

/** "Got it": what's shown now counts as seen. */
export function markSeen(): void {
  if (mode.value === 'account') {
    clearArrivals();
    return;
  }
  const t = Date.now();
  seenAt.value = t;
  try {
    localStorage.setItem(KEY, String(t));
  } catch {
    // Private mode: asked again next time.
  }
}

/** When a change of the partner's became news here, or null if it isn't. */
function newsAt(e: Entry): number | null {
  if (e.by !== other(viewer.value)) return null;
  if (mode.value === 'account') return arrived.value?.[e.id] ?? null;
  return e.rec.updated_at > seenAt.value ? e.rec.updated_at : null;
}

/** The partner's changes since this device last looked, newest first. */
export const news = computed((): Hit[] => {
  const at = now.value;
  const found: { at: number; hit: Hit }[] = [];
  for (const e of byKind('event')) {
    const came = newsAt(e);
    if (e.rec.kind !== 'event' || came === null) continue;
    const d = e.rec.data;
    const t = nextTime(e, at);
    found.push({
      at: came,
      hit: {
        kind: 'plan',
        id: e.id,
        title: d.title,
        when: t.when,
        occ: t.occ,
        where: d.location,
        upcoming: t.up,
        repeats: !!d.rrule,
        // What they changed, when it's known: "Fri 7:30 PM → Sat 7 PM" (P-4).
        ...(d.was && d.was.by !== viewer.value && changeText(d)
          ? { change: changeText(d) as string }
          : {}),
      },
    });
  }
  for (const c of byKind('comment')) {
    const came = newsAt(c);
    if (c.rec.kind !== 'comment' || came === null) continue;
    const parent = findEntry(c.rec.data.parent_id);
    if (parent?.rec.kind !== 'event') continue;
    found.push({
      at: came,
      hit: {
        kind: 'note',
        id: c.id,
        planId: parent.id,
        planTitle: parent.rec.data.title,
        text: c.rec.data.text,
      },
    });
  }
  for (const list of allLists()) {
    const came = newsAt(list);
    if (came !== null) found.push({ at: came, hit: { kind: 'list', id: list.id, list } });
    for (const item of itemsOf(list.id)) {
      const cameItem = newsAt(item);
      if (cameItem !== null)
        found.push({ at: cameItem, hit: { kind: 'item', id: item.id, item, list } });
    }
  }
  if (mode.value === 'account')
    // Put back since (they undid it): it's among the plans again.
    for (const g of gone.value)
      if (!findEntry(g.id))
        found.push({ at: g.at, hit: { kind: 'gone', id: g.id, title: g.title, when: g.when } });
  return found.sort((a, b) => b.at - a.at).map((f) => f.hit);
});
