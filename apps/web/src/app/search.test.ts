// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it } from 'vitest';
import { createList, STARTING_POINTS, type StartingPoint } from './lists';
import {
  addComment,
  bulk,
  createEvent,
  type EventData,
  loadEntries,
  put,
  setBackend,
  setViewer,
} from './model';
import { fold, matches, search, terms } from './search';
import { now } from './select';

const plan = (over: Partial<EventData>): EventData => ({
  title: 'Plan',
  start: '2026-11-10T19:00',
  end: '2026-11-10T20:00',
  all_day: false,
  tz: 'UTC',
  rrule: null,
  owner: 'both',
  status: 'confirmed',
  proposed_by: null,
  privacy: 'full',
  location: null,
  notes: null,
  countdown: false,
  away: false,
  stub_id: null,
  ...over,
});

beforeEach(() => {
  setBackend({ mode: 'demo', deviceId: (s) => `test-${s}`, write: () => {} });
  loadEntries('a', []);
  now.value = Date.parse('2026-11-04T12:00:00Z');
});

describe('matching', () => {
  it('ignores case and accents, and matches from the start of words', () => {
    expect(fold('Café ÉTÉ')).toBe('cafe ete');
    expect(matches(terms('cafe'), 'Brunch at Café Luna')).toBe(true);
    expect(matches(terms('din'), 'Dinner with Jo')).toBe(true);
    expect(matches(terms('din'), 'Maya’s wedding')).toBe(false);
    expect(matches(terms('luna brunch'), 'Brunch at Café Luna')).toBe(true);
    expect(matches(terms('luna dinner'), 'Brunch at Café Luna')).toBe(false);
    expect(matches(terms('(a+'), 'nothing (a+b)')).toBe(true); // no regex injection
  });
});

describe('search', () => {
  it('finds plans by title, place or notes, upcoming first', () => {
    createEvent(
      plan({ title: 'Dinner at Vic’s', start: '2026-11-20T19:00', end: '2026-11-20T21:00' }),
    );
    createEvent(plan({ title: 'Lunch', location: 'Diner on 5th' }));
    createEvent(plan({ title: 'Old dinner', start: '2026-10-01T19:00', end: '2026-10-01T20:00' }));
    const hits = search('din').filter((h) => h.kind === 'plan');
    expect(hits.map((h) => h.kind === 'plan' && h.title)).toEqual([
      'Lunch',
      'Dinner at Vic’s',
      'Old dinner',
    ]);
  });

  it('a repeating plan points at its next day', () => {
    createEvent(
      plan({
        title: 'Swim',
        start: '2026-10-05T07:00',
        end: '2026-10-05T08:00',
        rrule: 'FREQ=WEEKLY',
      }),
    );
    const hit = search('swim')[0];
    expect(hit?.kind === 'plan' && hit.occ).toBe('2026-11-09T07:00');
  });

  it('finds list items, list names and notes on plans', () => {
    const list = createList('Groceries', STARTING_POINTS[0] as StartingPoint, false);
    put('item', {
      list_id: list,
      text: 'Oat milk',
      done: false,
      assignee: null,
      due: null,
      sort_key: 'V',
    } as never);
    const id = createEvent(plan({ title: 'Brunch' }));
    addComment(id, 'Bring the oat cookies');
    const kinds = search('oat').map((h) => h.kind);
    expect(kinds).toEqual(['item', 'note']);
    expect(search('groc').map((h) => h.kind)).toEqual(['list']);
  });

  it('never finds a partner’s private plan by its title', () => {
    createEvent(plan({ title: 'Therapy', owner: 'a', privacy: 'busy' }));
    expect(search('therapy')).toHaveLength(1); // the owner finds it
    setViewer('b');
    expect(search('therapy')).toHaveLength(0);
  });
});

describe('what search used to miss', () => {
  it('finds curly apostrophes by straight ones, and the other way round', () => {
    createEvent(plan({ title: 'Mum’s birthday' }));
    createEvent(plan({ title: "Dinner at Vic's" }));
    expect(search("mum's")).toHaveLength(1);
    expect(search('mum’s')).toHaveLength(1);
    expect(search('vic’s')).toHaveLength(1);
    expect(matches(terms('"big'), 'The “big” one')).toBe(true);
  });

  it('dates plans more than a year away, either way, and sorts them', () => {
    const on = (title: string, day: string, rrule: string | null = null) =>
      createEvent(plan({ title, start: `${day}T19:00`, end: `${day}T20:00`, rrule }));
    on('Party long ago', '2019-05-01');
    on('Party soon', '2026-11-20');
    on('Party in two years', '2028-12-01');
    on('Party on leap day', '2024-02-29', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29');
    on('Party, over', '2020-01-06', 'FREQ=WEEKLY;COUNT=3');
    const hits = search('party').flatMap((h) => (h.kind === 'plan' ? [h] : []));
    expect(
      hits.map((h) => [h.title, h.upcoming, h.when && new Date(h.when).toISOString().slice(0, 10)]),
    ).toEqual([
      ['Party soon', true, '2026-11-20'],
      ['Party on leap day', true, '2028-02-29'],
      ['Party in two years', true, '2028-12-01'],
      ['Party, over', false, '2020-01-20'],
      ['Party long ago', false, '2019-05-01'],
    ]);
  });

  it('stays quick with many finished and far-off plans', () => {
    bulk(() => {
      for (let i = 0; i < 300; i++)
        createEvent(
          plan({
            title: `Class ${i}`,
            start: '2016-01-04T07:00',
            end: '2016-01-04T08:00',
            rrule: 'FREQ=DAILY;COUNT=10',
          }),
        );
    });
    const t = performance.now();
    expect(search('class')).toHaveLength(50);
    expect(performance.now() - t).toBeLessThan(1500);
  });
});
