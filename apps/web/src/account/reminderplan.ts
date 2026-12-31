// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Which reminders each person should get, and what they say (ADR 0018).
 *
 * Worked out from the records, on any device that can read them: my phone
 * plans my reminders, and my partner's phone plans mine for the plans we
 * share, so they stay right when only one of us opens the app. Two devices
 * must come to the same list, so everything here depends only on the records,
 * the day, and the clock of the person being reminded (never this device's).
 */
import type { ReminderClock } from '@ours/core/crypto';
import { dateIn, expand, toInstant, toWall } from '@ours/core/time';
import { type Entry, type Slot, store } from '../app/model';
import { allDayParts, duration, remindersOf } from '../app/reminders';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** How far ahead reminders are kept on the server, from the start of the (UTC) day. */
export const HORIZON_DAYS = 60;
/** The most kept in one list: the soonest. */
export const MAX_PLANNED = 300;
/** The longest one stays good for (core's MAX_LIFETIME_MS). */
const MAX_LIFETIME = 7 * DAY;

/** `private`: from records only that person can read. `shared`: from ones both can. */
export type ListName = 'private' | 'shared';

export interface Planned {
  fire_at: number;
  /** No use after this: the plan has started, or the day is over. */
  expires_at: number;
  title: string;
  body: string;
  /** Absent for the one that asks to open the app. */
  record_id?: string;
}

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DOW_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const utc = (date: string) => new Date(`${date}T00:00:00Z`);
const dayMonth = (date: string) =>
  `${utc(date).getUTCDate()} ${MON[utc(date).getUTCMonth()] ?? ''}`;

/** "7 PM" or "19:00", as the person being reminded reads it. */
function time(hhmm: string, h12: boolean): string {
  if (!h12) return hhmm;
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** The time, with the day if it isn't the day of the reminder: "7 PM", "Sat 7 PM", "Sat 14 Mar, 7 PM". */
function timeOn(date: string, hhmm: string, firedOn: string, h12: boolean): string {
  const t = time(hhmm, h12);
  if (date === firedOn) return t;
  const dow = DOW[utc(date).getUTCDay()] ?? '';
  const days = (utc(date).getTime() - utc(firedOn).getTime()) / DAY;
  return days < 7 ? `${dow} ${t}` : `${dow} ${dayMonth(date)}, ${t}`;
}

/** "Saturday", or "Saturday 14 Mar" from a week ahead. */
function dayName(date: string, daysBefore: number): string {
  const name = DOW_LONG[utc(date).getUTCDay()] ?? '';
  return daysBefore < 7 ? name : `${name} ${dayMonth(date)}`;
}

/** "In a week", "In 2 weeks", "In 3 days", "Tomorrow", "Today". */
function lead(daysBefore: number): string {
  if (daysBefore === 0) return 'Today';
  if (daysBefore === 1) return 'Tomorrow';
  if (daysBefore === 7) return 'In a week';
  return daysBefore % 7 === 0 ? `In ${daysBefore / 7} weeks` : `In ${daysBefore} days`;
}

/** Until the given time, rounded up to the hour, and at least an hour. */
function goodUntil(fire: number, until: number): number {
  const at = Math.ceil(Math.max(until, fire + HOUR) / HOUR) * HOUR;
  return Math.min(at, fire + MAX_LIFETIME);
}

const joined = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ');

/** Reminders for a list, for one person, by fire time. */
export function planList(
  list: ListName,
  slot: Slot,
  clock: ReminderClock,
  now = Date.now(),
): Planned[] {
  const { tz, h12 } = clock;
  // From the start of the day, so every device plans the same list all day.
  // What's past stays in it for as long as it's good: it may still be waiting.
  const today = Math.floor(now / DAY) * DAY;
  const from = today - MAX_LIFETIME;
  const to = today + HORIZON_DAYS * DAY;
  // Each list is made only from records everyone who plans it can read.
  const mine = (e: Entry) =>
    list === 'shared' ? e.scope === 'space' : e.scope === 'user' && e.owner === slot;
  const entries = store.value.entries.filter(mine);
  const byId = new Map(
    (list === 'shared' ? entries : store.value.entries).map((e) => [e.id, e] as const),
  );
  const out: Planned[] = [];
  const add = (p: Planned) => {
    if (p.fire_at >= from && p.fire_at < to && p.expires_at > today) out.push(p);
  };

  const plan = (e: Entry) => {
    if (e.rec.kind === 'event') {
      const d = e.rec.data;
      const reminders = remindersOf(d, slot);
      if (!reminders.length || d.status === 'declined') return;
      const longest = Math.max(...reminders) * MIN;
      for (const o of expand(d, from - DAY, to + Math.max(longest, 0) + DAY, tz)) {
        const wall = toWall(o.start, tz);
        const date = wall.slice(0, 10);
        for (const minutes of reminders) {
          const { daysBefore } = allDayParts(minutes);
          const fire = d.all_day ? onDay(date, minutes, tz) : o.start - minutes * MIN;
          add({
            fire_at: fire,
            expires_at: goodUntil(fire, d.all_day ? endOfDay(date, tz) : o.start),
            record_id: e.id,
            title: d.title,
            body: d.all_day
              ? joined(lead(daysBefore), daysBefore ? dayName(date, daysBefore) : null, d.location)
              : joined(
                  minutes === 0 ? 'Starting now' : `In ${duration(minutes)}`,
                  timeOn(date, wall.slice(11, 16), dateIn(fire, tz), h12),
                  d.location,
                ),
          });
        }
      }
    } else if (e.rec.kind === 'item') {
      // Chores with a due date and reminders, for whoever's on them (both of
      // you when nobody or both are). Only the next due date: ticking a
      // repeating one moves it on, and its reminders with it.
      const d = e.rec.data;
      if (d.done || !d.due || !d.reminders?.length) return;
      if (d.before_days !== undefined && d.before_days !== null) return;
      if (d.assignee && d.assignee !== 'both' && d.assignee !== slot) return;
      const on = byId.get(d.list_id);
      if (on?.rec.kind !== 'list' || on.rec.data.archived || on.rec.data.stash) return;
      // Only where the time and reminders can be seen and changed: a list
      // that shows due dates, not one counted from a plan.
      if (!showsDue(on.rec.data) || byId.get(on.rec.data.plan_id ?? '')?.rec.kind === 'event')
        return;
      const anchor = d.time ? toInstant(`${d.due}T${d.time}`, tz) : 0;
      for (const minutes of new Set(d.reminders)) {
        const fire = d.time ? anchor - minutes * MIN : onDay(d.due, minutes, tz);
        const { daysBefore } = allDayParts(minutes);
        const days = daysBefore === 1 ? 'Due tomorrow' : `Due in ${daysBefore} days`;
        add({
          fire_at: fire,
          expires_at: goodUntil(fire, d.time ? anchor : endOfDay(d.due, tz)),
          record_id: e.id,
          title: d.text,
          body: d.time
            ? joined(
                minutes <= 0 ? 'Due now' : `Due in ${duration(minutes)}`,
                timeOn(d.due, d.time, dateIn(fire, tz), h12),
                on.rec.data.name,
              )
            : joined(
                daysBefore === 0 ? 'Due today' : days,
                daysBefore ? dayName(d.due, daysBefore) : null,
                on.rec.data.name,
              ),
        });
      }
    }
  };
  for (const e of entries) {
    try {
      plan(e);
    } catch {
      // Times this device can't work out (a zone it doesn't know, say): the
      // others still get their reminders.
    }
  }
  const order = (a: Planned, b: Planned) =>
    a.fire_at - b.fire_at ||
    (a.record_id ?? '').localeCompare(b.record_id ?? '', 'en') ||
    a.expires_at - b.expires_at;
  out.sort(order);
  const past = out.filter((p) => p.fire_at < today).slice(-MAX_PLANNED);
  return [...past, ...out.filter((p) => p.fire_at >= today).slice(0, MAX_PLANNED)];
}

/**
 * Reminders reach 60 days ahead of the last time one of you opened the app.
 * Before they run out, one says so. (Moved on every day it's opened.)
 */
export function planNudge(clock: ReminderClock, now = Date.now()): Planned {
  const date = new Date(Math.floor(now / DAY) * DAY + (HORIZON_DAYS - 7) * DAY)
    .toISOString()
    .slice(0, 10);
  const fire = toInstant(`${date}T10:00`, clock.tz);
  return {
    fire_at: fire,
    expires_at: fire + MAX_LIFETIME,
    title: 'Open Ours to keep your reminders coming',
    body: 'It hasn’t been opened on this account for a while, and reminders are only set 60 days ahead.',
  };
}

/**
 * An all-day reminder: so many days before, at that time of day (6 PM the
 * evening before is 6 PM, also when the clocks change that night).
 */
function onDay(date: string, minutes: number, tz: string): number {
  const { daysBefore, time: at } = allDayParts(minutes);
  const day = new Date(utc(date).getTime() - daysBefore * DAY).toISOString().slice(0, 10);
  return toInstant(`${day}T${at}`, tz);
}

const endOfDay = (date: string, tz: string) =>
  toInstant(`${new Date(utc(date).getTime() + DAY).toISOString().slice(0, 10)}T00:00`, tz);

/**
 * Whether a list shows due dates: its features, or for lists made before
 * features, its kind (as `featuresOf` in app/lists.ts, which this module
 * doesn't import: that would load the whole lists module at start-up).
 */
function showsDue(l: { features?: readonly string[] | undefined; kind: string }): boolean {
  return (l.features ?? (l.kind === 'ideas' || l.kind === 'gifts' ? [] : ['due'])).includes('due');
}
