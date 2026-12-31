// SPDX-License-Identifier: AGPL-3.0-or-later
/** Which reminders each person gets, what they say, and that both devices agree (ADR 0018). */
import { toInstant } from '@ours/core/time';
import { beforeEach, describe, expect, it } from 'vitest';
import { createEvent, loadEntries, put, setBackend, store, update } from '../app/model';
import { reminderText } from './latetext';
import { HORIZON_DAYS, MAX_PLANNED, planList, planNudge } from './reminderplan';

const DAY = 86_400_000;
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const clock = { tz: zone, h12: true };
const plannedReminders = (now = Date.now()) => planList('shared', 'a', clock, now);
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dow = (day: string) => DOW[new Date(`${day}T00:00:00Z`).getUTCDay()];

beforeEach(() => {
  setBackend({ mode: 'demo', deviceId: (s) => `test-${s}`, write: () => {} });
  loadEntries('a', []);
});

type Event = Parameters<typeof createEvent>[0];
const event = (over: Partial<Event>): Event => ({
  title: 'Dinner',
  start: '2026-03-14T19:00',
  end: '2026-03-14T21:00',
  all_day: false,
  tz: 'Europe/London',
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
  remind: { a: 15, b: 15 },
  ...over,
});
const london = { tz: 'Europe/London', h12: true };
const at = (wall: string, tz = 'Europe/London') => toInstant(wall, tz);

describe('several reminders per plan', () => {
  it('plans one push per reminder, with all-day offsets counted from 9 AM', () => {
    const now = Date.now();
    const day = new Date(now + 3 * 86_400_000).toISOString().slice(0, 10);
    createEvent({
      title: 'Dinner',
      start: `${day}T19:00`,
      end: `${day}T21:00`,
      all_day: false,
      tz: 'UTC',
      rrule: null,
      away: false,
      owner: 'both',
      status: 'confirmed',
      proposed_by: null,
      privacy: 'full',
      location: 'Vic’s',
      notes: null,
      countdown: false,
      stub_id: null,
      remind: { a: [15, 60, 1440], b: null },
    });
    createEvent({
      title: 'Lisbon trip',
      start: day,
      end: new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10),
      all_day: true,
      tz: null,
      rrule: null,
      away: true,
      owner: 'both',
      status: 'confirmed',
      proposed_by: null,
      privacy: 'full',
      location: null,
      notes: null,
      countdown: true,
      stub_id: null,
      remind: { a: [900], b: null },
    });
    const planned = plannedReminders(now);
    const dinner = planned.filter((p) => p.title === 'Dinner');
    expect(dinner).toHaveLength(3);
    expect(dinner.map((p) => p.body)).toEqual([
      `In 1 day · ${dow(day)} 7 PM · Vic’s`,
      'In 1 hour · 7 PM · Vic’s',
      'In 15 minutes · 7 PM · Vic’s',
    ]);
    const trip = planned.find((p) => p.title === 'Lisbon trip');
    // 6 PM the evening before, in the viewer's zone.
    expect(new Date(trip?.fire_at ?? 0).toISOString().slice(11, 16)).toBe(
      new Date(Date.parse(`${day}T09:00:00`) - 15 * 3_600_000).toISOString().slice(11, 16),
    );
    expect(trip?.body).toMatch(/^Tomorrow · /);
  });

  it('remind whoever’s on a chore, at its time or from 9 AM on the day', () => {
    const now = Date.now();
    const day = new Date(now + 2 * 86_400_000).toISOString().slice(0, 10);
    const home = put('list', { name: 'Home', kind: 'chores', private: false }, { scope: 'space' });
    const chore = (text: string, extra: Record<string, unknown>) =>
      put(
        'item',
        {
          list_id: home,
          text,
          done: false,
          assignee: null,
          due: day,
          sort_key: 'V',
          ...extra,
        },
        { scope: 'space' },
      );
    chore('Bins', { time: '19:00', reminders: [15, 0], assignee: 'a' });
    chore('Water the plants', { reminders: [0] }); // nobody on it: both of us
    chore('Hoover', { time: '10:00', reminders: [30], assignee: 'b' }); // Alex's
    const done = chore('Recycling', { time: '08:00', reminders: [0], assignee: 'a' });
    update<'item'>(done, { done: true });
    chore('No reminder', { time: '08:00', assignee: 'a' });

    const planned = plannedReminders(now).filter((p) => p.record_id !== '');
    const titles = planned.map((p) => p.title);
    expect(titles).toContain('Bins');
    expect(titles).toContain('Water the plants');
    expect(titles).not.toContain('Hoover');
    expect(titles).not.toContain('Recycling');
    expect(titles).not.toContain('No reminder');
    const bins = planned.filter((p) => p.title === 'Bins');
    expect(bins.map((p) => p.body)).toEqual([
      'Due in 15 minutes · 7 PM · Home',
      'Due now · 7 PM · Home',
    ]);
    expect(bins[1]?.fire_at).toBe(Date.parse(`${day}T19:00:00`));
    const plants = planned.find((p) => p.title === 'Water the plants');
    expect(plants?.body).toBe('Due today · Home');
    expect(plants?.fire_at).toBe(Date.parse(`${day}T09:00:00`));
  });

  it('chores on archived, saved or plan lists, or past, don’t remind; duplicates count once', () => {
    const now = Date.now();
    const day = new Date(now + 2 * 86_400_000).toISOString().slice(0, 10);
    const past = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
    const mk = (extra: Record<string, unknown>) =>
      put('list', { name: 'L', kind: 'chores', private: false, ...extra }, { scope: 'space' });
    const chore = (list: string, text: string, extra: Record<string, unknown> = {}) =>
      put(
        'item',
        {
          list_id: list,
          text,
          done: false,
          assignee: null,
          due: day,
          sort_key: 'V',
          reminders: [0, 0],
          ...extra,
        },
        { scope: 'space' },
      );
    chore(mk({}), 'Kept');
    chore(mk({ archived: true }), 'Archived');
    chore(mk({ stash: true }), 'Saved');
    chore(mk({}), 'Gone by', { due: past });
    chore(mk({ features: ['tick'] }), 'No dates here');
    // "Later that day": 6 PM on the day, without a time.
    chore(mk({}), 'Evening', { reminders: [-540] });
    const planned = plannedReminders(now);
    expect(planned.filter((p) => p.title === 'Kept')).toHaveLength(1);
    for (const t of ['Archived', 'Saved', 'Gone by', 'No dates here'])
      expect(planned.map((p) => p.title)).not.toContain(t);
    expect(planned.find((p) => p.title === 'Evening')?.fire_at).toBe(Date.parse(`${day}T18:00:00`));
  });
});

describe('what a reminder says, and until when it’s good', () => {
  const now = at('2026-03-10T08:00');
  const one = (over: Partial<Event>, c = london) => {
    loadEntries('a', []);
    createEvent(event(over));
    return planList('shared', 'a', c, now);
  };

  it('names the day when it isn’t today', () => {
    expect(one({ remind: { a: [0, 90, 1440], b: null } }).map((p) => p.body)).toEqual([
      'In 1 day · Sat 7 PM',
      'In 1 hour 30 minutes · 7 PM',
      'Starting now · 7 PM',
    ]);
  });

  it('is good until the plan starts, or an hour if that’s longer', () => {
    const [day, start] = one({ remind: { a: [0, 1440], b: null } });
    expect(day?.expires_at).toBe(at('2026-03-14T19:00'));
    expect(start?.expires_at).toBe(at('2026-03-14T20:00'));
    // Long ones: a week at most.
    expect(
      one({ start: '2026-04-14T19:00', end: '2026-04-14T20:00', remind: { a: 20160, b: null } })[0],
    ).toMatchObject({ fire_at: at('2026-03-31T19:00'), expires_at: at('2026-04-07T19:00') });
  });

  it('all-day plans count from 9 AM, across a clock change, and last the day', () => {
    // The clocks go forward on Sunday 29 March.
    const [p] = one({
      start: '2026-03-29',
      end: '2026-03-30',
      all_day: true,
      tz: null,
      remind: { a: 900, b: null },
    });
    expect(p).toMatchObject({
      fire_at: at('2026-03-28T18:00'),
      expires_at: at('2026-03-30T00:00'),
      body: 'Tomorrow · Sunday',
    });
  });

  it('uses the clock of the person being reminded, not this device’s', () => {
    expect(one({}, { tz: 'America/New_York', h12: false })[0]?.body).toBe('In 15 minutes · 15:00');
  });

  it('one that arrives late doesn’t say how long there is to go', () => {
    expect(reminderText('In 1 day · Sat 7 PM · Vic’s', 0)).toBe('In 1 day · Sat 7 PM · Vic’s');
    expect(reminderText('In 1 day · Sat 7 PM · Vic’s', 600_000)).toBe('Sat 7 PM · Vic’s');
    expect(reminderText('Due tomorrow · Saturday · Home', 600_000)).toBe('Saturday · Home');
    expect(reminderText('Due today · Home', 600_000)).toBe('Due today · Home');
    expect(reminderText('Today', 600_000)).toBe('Today');
  });
});

describe('the lists', () => {
  const now = at('2026-03-10T08:00');

  it('either person’s device plans the same list for a person', () => {
    createEvent(event({ remind: { a: [15, 60], b: 30 } }));
    createEvent(
      event({ title: 'Gym', rrule: 'FREQ=WEEKLY', owner: 'b', remind: { a: null, b: 10 } }),
    );
    createEvent(
      event({ title: 'Therapy', owner: 'a', privacy: 'busy', remind: { a: 60, b: null } }),
    );
    const entries = store.value.entries;
    const mine = planList('shared', 'a', london, now);
    const theirs = planList('shared', 'b', london, now);
    expect(mine.length).toBeGreaterThan(1);
    expect(theirs.length).toBeGreaterThan(5);
    // The other person's device: the same shared records, in another order,
    // and never my private ones.
    loadEntries('b', entries.filter((e) => e.scope === 'space').reverse());
    expect(planList('shared', 'a', london, now + 5 * 3_600_000)).toEqual(mine);
    expect(planList('shared', 'b', london, now + 5 * 3_600_000)).toEqual(theirs);
  });

  it('a private plan is only ever in its owner’s private list', () => {
    createEvent(
      event({ title: 'Therapy', owner: 'a', privacy: 'busy', remind: { a: 60, b: null } }),
    );
    const titles = (list: 'private' | 'shared', slot: 'a' | 'b') =>
      planList(list, slot, london, now).map((p) => p.title);
    expect(titles('private', 'a')).toEqual(['Therapy']);
    for (const other of [titles('shared', 'a'), titles('shared', 'b'), titles('private', 'b')])
      expect(other).not.toContain('Therapy');
  });

  it('reaches 60 days ahead, the soonest first when there are too many', () => {
    createEvent(event({ start: '2026-05-08T19:00', end: '2026-05-08T20:00' }));
    createEvent(event({ title: 'Too far', start: '2026-05-12T19:00', end: '2026-05-12T20:00' }));
    expect(planList('shared', 'a', london, now).map((p) => p.title)).toEqual(['Dinner']);
    for (let i = 0; i < 6; i++)
      createEvent(
        event({
          title: `Daily ${i}`,
          start: '2026-03-01T12:00',
          end: '2026-03-01T13:00',
          rrule: 'FREQ=DAILY',
        }),
      );
    const list = planList('shared', 'a', london, now).filter(
      (p) => p.fire_at >= Math.floor(now / DAY) * DAY,
    );
    expect(list).toHaveLength(MAX_PLANNED);
    expect(list.at(-1)?.fire_at).toBeLessThan(at('2026-05-01T00:00'));
  });

  it('one plan it can’t work out doesn’t lose the others', () => {
    const id = createEvent(event({ title: 'Broken' }));
    createEvent(event({}));
    loadEntries(
      'a',
      store.value.entries.map((e) =>
        e.id === id
          ? { ...e, rec: { ...e.rec, data: { ...e.rec.data, tz: 'Not/AZone' } } as typeof e.rec }
          : e,
      ),
    );
    expect(planList('shared', 'a', london, now).map((p) => p.title)).toContain('Dinner');
  });

  it('asks to open the app a week before they run out', () => {
    const p = planNudge(london, now);
    expect(p.fire_at).toBe(Math.floor(now / DAY) * DAY + (HORIZON_DAYS - 7) * DAY + 9 * 3_600_000);
    expect(planNudge(london, now + 3_600_000)).toEqual(p);
  });
});
