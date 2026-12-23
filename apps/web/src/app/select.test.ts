// SPDX-License-Identifier: AGPL-3.0-or-later
import { toInstant } from '@ours/core/time';
import { beforeEach, describe, expect, it } from 'vitest';
import { createEvent, type EventData, findEntry, loadEntries, setBackend } from './model';
import {
  agendaFrom,
  changeText,
  clashText,
  conflictsFor,
  countdowns,
  emptyText,
  fmtLong,
  hereTimes,
  now,
  onPlanClock,
  planWhen,
  repeatText,
  routineWhileAway,
  shownDays,
  stillAhead,
  zone,
} from './select';

const plan = (p: Partial<EventData>): EventData => ({
  title: 'Plan',
  start: '2026-11-06T19:00',
  end: '2026-11-06T21:00',
  all_day: false,
  tz: zone,
  rrule: null,
  away: false,
  owner: 'a',
  status: 'confirmed',
  proposed_by: null,
  privacy: 'full',
  location: null,
  notes: null,
  countdown: false,
  stub_id: null,
  ...p,
});

beforeEach(() => {
  setBackend({ mode: 'demo', deviceId: (s) => `test-${s}`, write: () => {} });
  loadEntries('a', []);
  now.value = Date.parse('2026-11-03T12:00:00Z');
});

describe('conflicts (review 0009, P-3)', () => {
  const at = (w: string) => toInstant(w, zone);

  it('finds what a new plan would overlap, for the same person only', () => {
    createEvent(plan({ title: 'Book club' }));
    createEvent(plan({ title: 'Climbing', owner: 'b' }));
    const mine = conflictsFor(at('2026-11-06T20:00'), at('2026-11-06T22:00'), 'a');
    expect(mine.map((r) => r.title)).toEqual(['Book club']);
    const ours = conflictsFor(at('2026-11-06T20:00'), at('2026-11-06T22:00'), 'both');
    expect(ours.map((r) => r.title).sort()).toEqual(['Book club', 'Climbing']);
    expect(conflictsFor(at('2026-11-06T21:00'), at('2026-11-06T22:00'), 'a')).toEqual([]);
    expect(clashText(mine, { me: 'a', partner: 'Alex' })).toBe('Overlaps Book club (yours)');
    expect(
      clashText(
        ours.filter((r) => r.owner === 'b'),
        { me: 'a', partner: 'Alex' },
      ),
    ).toBe('Overlaps Climbing (Alex’s)');
  });

  it('leaves out the plan itself, and plans marked declined', () => {
    const id = createEvent(plan({ title: 'Dinner' }));
    createEvent(plan({ title: 'No', status: 'declined', proposed_by: 'a' }));
    expect(conflictsFor(at('2026-11-06T19:00'), at('2026-11-06T20:00'), 'a', id)).toEqual([]);
  });

  it('marks overlapping rows on the day, and routines while away', () => {
    createEvent(plan({ title: 'Book club' }));
    createEvent(plan({ title: 'Drinks', start: '2026-11-06T20:00', end: '2026-11-06T22:00' }));
    createEvent(
      plan({
        title: 'Gym',
        owner: 'b',
        start: '2026-11-06T07:00',
        end: '2026-11-06T08:00',
        rrule: 'FREQ=DAILY',
      }),
    );
    createEvent(
      plan({
        title: 'Work trip',
        owner: 'b',
        all_day: true,
        away: true,
        tz: null,
        start: '2026-11-06',
        end: '2026-11-08',
      }),
    );
    const day = agendaFrom('2026-11-06', 1)[0];
    if (!day) throw new Error('no day');
    const clashing = day.rows.filter((r) => day.clash.has(r.key)).map((r) => r.title);
    expect(clashing.sort()).toEqual(['Book club', 'Drinks']);
    const gym = day.rows.find((r) => r.title === 'Gym');
    expect(gym && routineWhileAway(gym, day)).toBe(true);
    const book = day.rows.find((r) => r.title === 'Book club');
    expect(book && routineWhileAway(book, day)).toBe(false);
  });
});

/** A zone whose clock isn't this device's, whatever zone the tests run in. */
const away = zone === 'Asia/Tokyo' ? 'Europe/London' : 'Asia/Tokyo';

describe('times from another zone', () => {
  const call = plan({ start: '2026-11-06T18:00', end: '2026-11-06T19:00', tz: away });

  it('are shown on this device’s clock, with the plan’s own beside it', () => {
    const here = hereTimes(call);
    expect(toInstant(here.start, zone)).toBe(toInstant(call.start, away));
    expect(toInstant(here.end, zone)).toBe(toInstant(call.end, away));
    expect(planWhen(call)).toContain(`in ${away.split('/')[1]}`);
    // The same words as a plan made here at that time, then the other clock.
    expect(planWhen(call).startsWith(planWhen({ ...call, ...here, tz: zone }))).toBe(true);
    expect(planWhen(plan({}))).not.toContain(' in ');
  });

  it('go back to the plan’s clock when a new time is picked here', () => {
    const here = hereTimes(call);
    expect(onPlanClock(here.start, call)).toBe(call.start);
    expect(onPlanClock('2026-11-06T09:00', plan({}))).toBe('2026-11-06T09:00');
  });

  it('are converted on both sides of a change', () => {
    const was = { by: 'b' as const, start: '2026-11-06T17:00', end: '2026-11-06T18:00' };
    const text = changeText({ ...call, was }) ?? '';
    const [from, to] = text.split(' → ');
    expect(to).toBe(planWhen(call));
    expect(from).toBe(planWhen({ ...call, ...was, ...hereTimes({ ...call, ...was }), tz: zone }));
  });
});

describe('dates in words', () => {
  it('give the year when it isn’t clear', () => {
    expect(fmtLong('2026-12-25')).toBe('Fri, Dec 25');
    expect(fmtLong('2027-01-04')).toBe('Mon, Jan 4');
    expect(fmtLong('2028-06-10')).toBe('Sat, Jun 10, 2028');
  });

  it('keep an evening that ends after midnight on one day', () => {
    const late = planWhen(plan({ start: '2026-11-20T21:00', end: '2026-11-21T01:00' }));
    expect(late).toContain('Nov 20');
    expect(late).not.toContain('Nov 21');
  });

  it('name month-end and nth-weekday repeats', () => {
    expect(repeatText('FREQ=MONTHLY;BYMONTHDAY=-1')).toBe('Every month on the last day');
    expect(repeatText('FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1')).toBe(
      'Every month on the 30th',
    );
    expect(repeatText('FREQ=MONTHLY;BYDAY=1MO')).toBe('Every month on the first Monday');
    expect(repeatText('FREQ=MONTHLY;BYDAY=-1FR')).toBe('Every month on the last Friday');
  });
});

describe('countdowns', () => {
  const day = (p: Partial<EventData>) =>
    plan({ all_day: true, tz: null, countdown: true, owner: 'both', ...p });

  it('a yearly one counts to its next time, not its first', () => {
    createEvent(
      day({
        title: 'Anniversary',
        start: '2020-11-10',
        end: '2020-11-11',
        rrule: 'FREQ=YEARLY',
      }),
    );
    expect(countdowns.value.map((c) => [c.title, c.days])).toEqual([['Anniversary', 7]]);
  });

  it('leaves out ones declined and ones over', () => {
    createEvent(
      day({
        title: 'No',
        start: '2026-12-01',
        end: '2026-12-02',
        status: 'declined',
        proposed_by: 'a',
      }),
    );
    createEvent(day({ title: 'Past', start: '2026-10-01', end: '2026-10-02' }));
    expect(countdowns.value).toEqual([]);
  });
});

describe('still ahead', () => {
  const ahead = (p: Partial<EventData>) => {
    const e = findEntry(createEvent(plan(p)));
    return !!e && stillAhead(e, '2026-11-03');
  };
  it('a repeating plan that began long ago is, until it ends', () => {
    const start = { start: '2026-01-05T19:00', end: '2026-01-05T20:00' };
    expect(ahead({ ...start, rrule: 'FREQ=WEEKLY' })).toBe(true);
    expect(ahead({ ...start, rrule: 'FREQ=WEEKLY;UNTIL=20260301T235959Z' })).toBe(false);
    expect(ahead(start)).toBe(false);
  });
});

describe('filters', () => {
  it('an empty day says what they hide', () => {
    createEvent(plan({ title: 'Book club' }));
    const [day] = shownDays(agendaFrom('2026-11-06', 1), new Set(['mine']));
    const [quiet] = shownDays(agendaFrom('2026-11-07', 1), new Set(['mine']));
    expect(day && emptyText(day)).toBe('1 plan hidden by your filter');
    expect(quiet && emptyText(quiet)).toBe('Nothing planned');
  });
});
