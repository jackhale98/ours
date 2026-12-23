// SPDX-License-Identifier: AGPL-3.0-or-later
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { toBase64Url } from '../crypto/bytes';
import { uuidv7 } from '../schema/ids';
import type { DecodedRecord, ItemData, ListData } from '../schema/records';
import { compareWrites, nextTimestamp } from './clock';
import { mergeRecord } from './merge';
import { PullQuery, PushRequest } from './protocol';

const writer = { now: 5000, device_id: 'dev-me' };

const item = (data: Partial<ItemData>, updated_at: number, device_id: string): DecodedRecord => ({
  kind: 'item',
  deleted: false,
  data: {
    list_id: 'l1',
    text: 'Milk',
    done: false,
    assignee: null,
    due: null,
    sort_key: 'V',
    ...data,
  },
  updated_at,
  device_id,
});

const event = (title: string, updated_at: number, device_id: string): DecodedRecord => ({
  kind: 'event',
  deleted: false,
  data: {
    title,
    start: '2026-11-06T19:00',
    end: '2026-11-06T20:00',
    all_day: false,
    tz: 'UTC',
    rrule: null,
    owner: 'a',
    status: 'confirmed',
    proposed_by: null,
    privacy: 'full',
    location: null,
    notes: null,
    countdown: false,
    away: false,
    stub_id: null,
  },
  updated_at,
  device_id,
});

describe('clock', () => {
  it('never goes backwards relative to what was seen', () => {
    expect(nextTimestamp(100, undefined)).toBe(100);
    expect(nextTimestamp(100, 50)).toBe(100);
    expect(nextTimestamp(100, 200)).toBe(201);
    expect(nextTimestamp(100.9, 100)).toBe(101);
  });

  it('orders by time then device', () => {
    expect(
      compareWrites({ updated_at: 1, device_id: 'b' }, { updated_at: 2, device_id: 'a' }),
    ).toBe(-1);
    expect(
      compareWrites({ updated_at: 2, device_id: 'a' }, { updated_at: 2, device_id: 'b' }),
    ).toBe(-1);
    expect(
      compareWrites({ updated_at: 2, device_id: 'b' }, { updated_at: 2, device_id: 'a' }),
    ).toBe(1);
    expect(
      compareWrites({ updated_at: 2, device_id: 'a' }, { updated_at: 2, device_id: 'a' }),
    ).toBe(0);
  });
});

describe('mergeRecord', () => {
  it('takes remote when there is no local copy', () => {
    const remote = event('A', 1, 'x');
    expect(mergeRecord(undefined, undefined, remote, false, writer)).toEqual({
      action: 'take-remote',
      record: remote,
    });
  });

  it('takes a newer remote when nothing is pending', () => {
    const local = event('old', 1, 'x');
    const remote = event('new', 2, 'y');
    expect(mergeRecord(local, local, remote, false, writer).action).toBe('take-remote');
  });

  it('keeps local and re-pushes when the server replays an older version', () => {
    const local = event('newest', 10, 'x');
    const replay = event('stale', 3, 'x');
    expect(mergeRecord(local, local, replay, false, writer)).toEqual({
      action: 'keep-local',
      record: local,
    });
  });

  it('treats an identical write as already synced', () => {
    const r = event('same', 4, 'x');
    expect(mergeRecord(r, r, r, true, writer).action).toBe('take-remote');
  });

  it('uses last-writer-wins for events with pending edits', () => {
    const base = event('base', 1, 'x');
    const local = event('mine', 3, 'me');
    const remote = event('theirs', 2, 'them');
    expect(mergeRecord(base, local, remote, true, writer)).toEqual({
      action: 'keep-local',
      record: local,
    });
    const laterRemote = event('theirs', 4, 'them');
    expect(mergeRecord(base, local, laterRemote, true, writer)).toEqual({
      action: 'take-remote',
      record: laterRemote,
    });
  });

  it('merges items field by field when different fields changed', () => {
    const base = item({}, 1, 'x');
    const local = item({ done: true }, 3, 'me');
    const remote = item({ text: 'Oat milk' }, 2, 'them');
    const out = mergeRecord(base, local, remote, true, writer);
    expect(out.action).toBe('merged');
    expect(out.record.data).toMatchObject({ done: true, text: 'Oat milk' });
    expect(out.record.updated_at).toBe(5000);
    expect(out.record.device_id).toBe('dev-me');
  });

  it('keeps a chore’s time and reminders together (they count from the time)', () => {
    const base = item({ due: '2026-11-09', time: '19:00', reminders: [15] }, 1, 'x');
    // One phone drops the time (its reminders start over); the other adds one.
    const local = item({ due: '2026-11-09', time: null, reminders: null }, 2, 'me');
    const remote = item({ due: '2026-11-09', time: '19:00', reminders: [15, 60] }, 3, 'them');
    const out = mergeRecord(base, local, remote, true, writer);
    expect(out.record.data).toMatchObject({ time: '19:00', reminders: [15, 60] });
    // Never the other side's reminders against this side's time.
    const later = item({ due: '2026-11-09', time: null, reminders: null }, 4, 'me');
    const out2 = mergeRecord(base, later, remote, true, writer);
    expect(out2.record.data).toMatchObject({ time: null, reminders: null });
    // A tick (moving the due date) still merges with a reminder change.
    const ticked = item({ due: '2026-11-16', time: '19:00', reminders: [15] }, 5, 'me');
    const out3 = mergeRecord(base, ticked, remote, true, writer);
    expect(out3.record.data).toMatchObject({ due: '2026-11-16', reminders: [15, 60] });
  });

  it('an older chore without the fields: a later save that leaves them out doesn’t undo a time', () => {
    const base = item({ due: '2026-11-09' }, 1, 'x');
    const remote = item({ due: '2026-11-09', time: '19:00', reminders: [15] }, 2, 'them');
    // A later note edit on a phone that wrote them as empty.
    const local = item(
      { due: '2026-11-09', note: 'Blue bin', time: null, reminders: null },
      3,
      'me',
    );
    const out = mergeRecord(base, local, remote, true, writer);
    expect(out.record.data).toMatchObject({ note: 'Blue bin', time: '19:00', reminders: [15] });
  });

  it('merges lists field by field: a rename on one phone and a pin on the other', () => {
    const list = (
      data: Partial<ListData>,
      updated_at: number,
      device_id: string,
    ): DecodedRecord => ({
      kind: 'list',
      deleted: false,
      data: { name: 'Groceries', kind: 'shopping', private: false, ...data },
      updated_at,
      device_id,
    });
    const base = list({ sections: ['Produce'] }, 1, 'x');
    const local = list({ sections: ['Produce'], pinned: true }, 3, 'me');
    const remote = list({ sections: ['Produce', 'Dairy'], name: 'Big shop' }, 2, 'them');
    const out = mergeRecord(base, local, remote, true, writer);
    expect(out.action).toBe('merged');
    expect(out.record.data).toMatchObject({
      name: 'Big shop',
      pinned: true,
      sections: ['Produce', 'Dairy'],
    });
  });

  it('keeps a deleted list deleted when the other side only moved or pinned it', () => {
    const list = (
      data: Partial<ListData>,
      updated_at: number,
      device_id: string,
    ): DecodedRecord => ({
      kind: 'list',
      deleted: false,
      data: { name: 'Gifts', kind: 'gifts', private: false, ...data },
      updated_at,
      device_id,
    });
    const gone = (updated_at: number, device_id: string): DecodedRecord => ({
      kind: 'list',
      deleted: true,
      data: null,
      updated_at,
      device_id,
    });
    const base = list({}, 1, 'x');
    // Deleted here first; the other phone's later reorder doesn't bring it back.
    expect(
      mergeRecord(
        base,
        list({ sort_key: 'V', pinned: true }, 3, 'me'),
        gone(2, 'them'),
        true,
        writer,
      ).action,
    ).toBe('take-remote');
    // Stamped as a new write: with its old time, the other phone would take
    // the deletion for a replay and bring the list back.
    const kept = mergeRecord(base, gone(2, 'me'), list({ sort_key: 'V' }, 3, 'them'), true, writer);
    expect(kept.action).toBe('merged');
    expect(kept.record.deleted).toBe(true);
    expect(kept.record.updated_at).toBeGreaterThan(3);
    // A real edit (a rename) that is later still wins, as before.
    expect(
      mergeRecord(base, gone(2, 'me'), list({ name: 'Presents' }, 3, 'them'), true, writer).action,
    ).toBe('take-remote');
  });

  it('stamps merged results after both inputs even with a slow clock', () => {
    const base = item({}, 1, 'x');
    const out = mergeRecord(
      base,
      item({ done: true }, 9000, 'me'),
      item({ text: 'Oat milk' }, 9500, 'them'),
      true,
      writer,
    );
    expect(out.record.updated_at).toBe(9501);
  });

  it('lets the later writer win a field both sides changed', () => {
    const base = item({}, 1, 'x');
    const out = mergeRecord(
      base,
      item({ text: 'A', done: true }, 3, 'me'),
      item({ text: 'B' }, 4, 'them'),
      true,
      writer,
    );
    expect(out.record.data).toMatchObject({ text: 'B', done: true });
  });

  it('collapses a field merge that equals one side', () => {
    const base = item({}, 1, 'x');
    const remote = item({ text: 'B' }, 4, 'them');
    expect(mergeRecord(base, item({ text: 'B' }, 3, 'me'), remote, true, writer)).toEqual({
      action: 'take-remote',
      record: remote,
    });
    const local = item({ done: true, text: 'B' }, 3, 'me');
    expect(mergeRecord(base, local, item({ text: 'B' }, 2, 'them'), true, writer).action).toBe(
      'keep-local',
    );
  });

  it('falls back to LWW without a base or with deletions', () => {
    const local = item({ done: true }, 3, 'me');
    const remote = item({ text: 'B' }, 4, 'them');
    expect(mergeRecord(undefined, local, remote, true, writer).action).toBe('take-remote');
    const tombstone: DecodedRecord = {
      kind: 'item',
      deleted: true,
      data: null,
      updated_at: 5,
      device_id: 'them',
    };
    expect(mergeRecord(item({}, 1, 'x'), local, tombstone, true, writer)).toEqual({
      action: 'take-remote',
      record: tombstone,
    });
    const laterEdit = item({ done: true }, 6, 'me');
    expect(mergeRecord(item({}, 1, 'x'), laterEdit, tombstone, true, writer).action).toBe(
      'keep-local',
    );
  });
});

describe('plans merge field by field (review 0009, P-5)', () => {
  type EventFields = Extract<DecodedRecord, { kind: 'event' }>['data'];
  const ev = (
    patch: Partial<EventFields>,
    updated_at: number,
    device_id: string,
  ): DecodedRecord => {
    const r = event('Dinner', updated_at, device_id);
    return {
      ...r,
      data: { ...(r.data as EventFields), rrule: 'FREQ=WEEKLY', ...patch },
    } as DecodedRecord;
  };
  const data = (r: DecodedRecord) => r.data as EventFields;

  it('keeps my reminder when Alex moves the time', () => {
    const base = ev({}, 1, 'x');
    const mine = ev({ remind: { a: [30], b: [] } }, 2, 'me');
    const theirs = ev({ start: '2026-11-06T20:00', end: '2026-11-06T21:00' }, 3, 'them');
    const out = mergeRecord(base, mine, theirs, true, writer);
    expect(out.action).toBe('merged');
    expect(data(out.record)).toMatchObject({ start: '2026-11-06T20:00', remind: { a: [30] } });
  });

  it('keeps both reminders when each of us sets our own', () => {
    const base = ev({ remind: { a: [], b: [] } }, 1, 'x');
    const out = mergeRecord(
      base,
      ev({ remind: { a: [15], b: [] } }, 2, 'me'),
      ev({ remind: { a: [], b: [60] } }, 3, 'them'),
      true,
      writer,
    );
    expect(data(out.record).remind).toEqual({ a: [15], b: [60] });
  });

  it('keeps both skipped days: I skip Christmas, Alex skips New Year', () => {
    const base = ev({ except: [] }, 1, 'x');
    const out = mergeRecord(
      base,
      ev({ except: [{ at: '2026-12-25T19:00', to: null }] }, 2, 'me'),
      ev({ except: [{ at: '2027-01-01T19:00', to: null }] }, 3, 'them'),
      true,
      writer,
    );
    expect(data(out.record).except?.map((x) => x.at)).toEqual([
      '2026-12-25T19:00',
      '2027-01-01T19:00',
    ]);
  });

  it('keeps Alex’s yes and my new place', () => {
    const base = ev({ status: 'proposed', proposed_by: 'a' }, 1, 'x');
    const out = mergeRecord(
      base,
      ev({ status: 'proposed', proposed_by: 'a', location: 'Vic’s' }, 2, 'me'),
      ev({ status: 'confirmed', proposed_by: null }, 3, 'them'),
      true,
      writer,
    );
    expect(data(out.record)).toMatchObject({
      status: 'confirmed',
      proposed_by: null,
      location: 'Vic’s',
    });
  });

  it('never half-merges a time: both moved it, the later move wins whole', () => {
    const base = ev({}, 1, 'x');
    const out = mergeRecord(
      base,
      ev({ start: '2026-11-06T18:00' }, 2, 'me'),
      ev({ end: '2026-11-06T22:00' }, 3, 'them'),
      true,
      writer,
    );
    expect(data(out.record)).toMatchObject({ start: '2026-11-06T19:00', end: '2026-11-06T22:00' });
  });

  it('skipped days follow a change of time, keeping the other side’s new skips', () => {
    const base = ev({ except: [{ at: '2026-11-13T19:00', to: null }] }, 1, 'x');
    const moved = ev(
      {
        start: '2026-11-06T20:00',
        end: '2026-11-06T21:00',
        except: [{ at: '2026-11-13T20:00', to: null }],
      },
      2,
      'me',
    );
    const skipped = ev(
      {
        except: [
          { at: '2026-11-13T19:00', to: null },
          { at: '2026-11-20T19:00', to: null },
        ],
      },
      3,
      'them',
    );
    const out = mergeRecord(base, moved, skipped, true, writer);
    expect(data(out.record).start).toBe('2026-11-06T20:00');
    // Alex's new skip comes along, at the new time.
    expect(data(out.record).except).toEqual([
      { at: '2026-11-13T20:00', to: null },
      { at: '2026-11-20T20:00', to: null },
    ]);
  });
});

it('drops the other side’s skips when the days themselves change', () => {
  const r = event('Gym', 1, 'x');
  type D = Extract<DecodedRecord, { kind: 'event' }>['data'];
  const mk = (p: Partial<D>, at: number, dev: string) =>
    ({
      ...r,
      updated_at: at,
      device_id: dev,
      data: { ...(r.data as D), rrule: 'FREQ=WEEKLY', ...p },
    }) as DecodedRecord;
  const out = mergeRecord(
    mk({ except: [] }, 1, 'x'),
    mk({ rrule: 'FREQ=DAILY' }, 2, 'me'),
    mk({ except: [{ at: '2026-11-13T19:00', to: null }] }, 3, 'them'),
    true,
    writer,
  );
  expect((out.record.data as D).rrule).toBe('FREQ=DAILY');
  expect((out.record.data as D).except ?? []).toEqual([]);
});

describe('plan merge, after its review', () => {
  type D = Extract<DecodedRecord, { kind: 'event' }>['data'];
  const base0 = event('Gym', 1, 'x');
  const mk = (p: Partial<D>, at: number, dev: string) =>
    ({
      ...base0,
      updated_at: at,
      device_id: dev,
      data: { ...(base0.data as D), rrule: 'FREQ=WEEKLY', ...p },
    }) as DecodedRecord;
  const get = (r: DecodedRecord) => r.data as D;
  const both = (b: DecodedRecord, l: DecodedRecord, r: DecodedRecord) => {
    const one = mergeRecord(b, l, r, true, writer);
    const two = mergeRecord(b, r, l, true, writer);
    expect(get(one.record)).toEqual(get(two.record));
    return get(one.record);
  };

  it('a day put back on one side survives a change of length on the other', () => {
    const skip = [{ at: '2026-11-13T19:00', to: null }];
    const out = both(
      mk({ except: skip }, 1, 'x'),
      mk({ except: skip, end: '2026-11-06T21:00' }, 2, 'me'),
      mk({ except: [] }, 3, 'them'),
    );
    expect(out.end).toBe('2026-11-06T21:00');
    expect(out.except).toEqual([]);
  });

  it('a moved day turned into a skip survives a change of time', () => {
    const moved = [
      { at: '2026-11-13T19:00', to: { start: '2026-11-14T19:00', end: '2026-11-14T20:00' } },
    ];
    const out = both(
      mk({ except: moved }, 1, 'x'),
      mk(
        {
          start: '2026-11-06T20:00',
          end: '2026-11-06T21:00',
          except: [{ ...moved[0], at: '2026-11-13T20:00' }] as D['except'],
        },
        2,
        'me',
      ),
      mk({ except: [{ at: '2026-11-13T19:00', to: null }] }, 3, 'them'),
    );
    expect(out.except).toEqual([{ at: '2026-11-13T20:00', to: null }]);
  });

  it('keeps both reminders set on a plan that had none', () => {
    const out = both(
      mk({}, 1, 'x'),
      mk({ remind: { a: [30], b: null } }, 2, 'me'),
      mk({ remind: { a: null, b: [60] } }, 3, 'them'),
    );
    expect(out.remind).toEqual({ a: [30], b: [60] });
  });

  it('does not carry skips from a repeat the other side dropped', () => {
    const out = both(
      mk({ except: [] }, 1, 'x'),
      mk({ rrule: 'FREQ=DAILY', except: [{ at: '2026-11-10T19:00', to: null }] }, 2, 'them'),
      mk({ start: '2026-11-06T20:00', end: '2026-11-06T21:00' }, 3, 'me'),
    );
    expect(out.rrule).toBe('FREQ=WEEKLY');
    expect(out.except ?? []).toEqual([]);
  });

  it('keeps away with the time: an all-day trip made timed loses it', () => {
    const allDay = { all_day: true, tz: null, start: '2026-11-06', end: '2026-11-08', rrule: null };
    const out = both(
      mk(allDay, 1, 'x'),
      mk({ ...allDay, away: true }, 2, 'me'),
      mk(
        {
          ...allDay,
          all_day: false,
          tz: 'UTC',
          start: '2026-11-06T09:00',
          end: '2026-11-06T10:00',
        },
        3,
        'them',
      ),
    );
    expect(out.all_day).toBe(false);
    expect(out.away).toBe(false);
  });
});

describe('mergeRecord after review', () => {
  const settings = (
    data: Record<string, unknown>,
    updated_at: number,
    device_id: string,
  ): DecodedRecord =>
    ({ kind: 'settings', deleted: false, data, updated_at, device_id }) as DecodedRecord;
  const member = (name: string, user_id: string) => ({ name, color: '#aa3300', user_id });

  it('merges nested settings edits from both sides', () => {
    const base = settings({ members: { a: member('Sam', 'u1'), b: member('Alex', 'u2') } }, 1, 'x');
    const local = settings(
      { members: { a: member('Sammy', 'u1'), b: member('Alex', 'u2') } },
      3,
      'me',
    );
    const remote = settings(
      { members: { a: member('Sam', 'u1'), b: member('Lex', 'u2') } },
      2,
      'them',
    );
    const out = mergeRecord(base, local, remote, true, writer);
    expect(out.action).toBe('merged');
    expect(out.record.data).toEqual({
      members: { a: member('Sammy', 'u1'), b: member('Lex', 'u2') },
    });
  });

  it('ignores __proto__ keys and never pollutes prototypes', () => {
    const base = item({}, 1, 'x');
    const evil = JSON.parse('{"__proto__": {"polluted": true}, "done": true}');
    const local = {
      ...item({}, 3, 'me'),
      data: { ...(item({}, 3, 'me').data as object), ...evil },
    } as DecodedRecord;
    const out = mergeRecord(base, local, item({ text: 'B' }, 2, 'them'), true, writer);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out.record.data)).toBe(Object.prototype);
    expect(Object.keys(out.record.data ?? {})).not.toContain('__proto__');
  });

  it('falls back to last-writer-wins when a merge would be invalid', () => {
    const base = item({}, 1, 'x');
    const local = {
      ...item({}, 3, 'me'),
      data: { ...(item({}, 3, 'me').data as object), extra: 1 },
    } as unknown as DecodedRecord;
    const remote = item({ text: 'B' }, 2, 'them');
    expect(mergeRecord(base, local, remote, true, writer)).toEqual({
      action: 'keep-local',
      record: local,
    });
    const laterRemote = item({ text: 'B' }, 9, 'them');
    expect(mergeRecord(base, local, laterRemote, true, writer).action).toBe('take-remote');
  });

  it('refuses non-finite clocks', () => {
    expect(() => nextTimestamp(Number.NaN, undefined)).toThrow(RangeError);
    expect(() => nextTimestamp(1, 1e300)).toThrow(RangeError);
  });
});

describe('protocol schemas', () => {
  const envelope = {
    id: uuidv7(),
    space_id: 's1',
    scope: 'space',
    owner_user_id: null,
    key_version: 1,
    nonce: toBase64Url(new Uint8Array(24)),
    ciphertext: toBase64Url(new Uint8Array(80)),
    deleted: false,
  };

  it('accepts a push and rejects duplicates or oversize batches', () => {
    expect(v.is(PushRequest, { space_id: 's1', items: [{ envelope, base_rev: 0 }] })).toBe(true);
    expect(
      v.is(PushRequest, {
        space_id: 's1',
        items: [
          { envelope, base_rev: 0 },
          { envelope, base_rev: 0 },
        ],
      }),
    ).toBe(false);
    expect(v.is(PushRequest, { space_id: 's1', items: [] })).toBe(false);
    expect(v.is(PushRequest, { space_id: 's2', items: [{ envelope, base_rev: 0 }] })).toBe(false);
    const many = Array.from({ length: 101 }, () => ({
      envelope: { ...envelope, id: uuidv7() },
      base_rev: 0,
    }));
    expect(v.is(PushRequest, { space_id: 's1', items: many })).toBe(false);
  });

  it('parses pull query strings with a default limit', () => {
    expect(v.parse(PullQuery, { space_id: 's1', since: '12' })).toEqual({
      space_id: 's1',
      since: 12,
      limit: 500,
    });
    expect(v.is(PullQuery, { space_id: 's1', since: '-1' })).toBe(false);
    expect(v.is(PullQuery, { space_id: 's1', since: '0', limit: '501' })).toBe(false);
  });
});

describe('two phones always end up the same', () => {
  type Phone = {
    id: string;
    base: DecodedRecord;
    rev: number;
    local: DecodedRecord;
    dirty: boolean;
  };

  /** One phone's sync, as account/sync.ts does it: push, merge on conflict, pull. */
  function syncOnce(server: { rec: DecodedRecord; rev: number }, p: Phone, now: number): boolean {
    let moved = false;
    const resolve = () => {
      const out = mergeRecord(p.base, p.local, server.rec, p.dirty, { now, device_id: p.id });
      p.base = server.rec;
      p.rev = server.rev;
      p.local = out.record;
      p.dirty = out.action !== 'take-remote';
      moved = true;
    };
    for (let i = 0; i < 10; i++) {
      if (p.dirty) {
        if (p.rev === server.rev) {
          server.rec = p.local;
          server.rev++;
          p.base = p.local;
          p.rev = server.rev;
          p.dirty = false;
          moved = true;
        } else resolve();
      } else if (p.rev !== server.rev) resolve();
      else return moved;
    }
    throw new Error('one phone never settled');
  }

  function settle(base: DecodedRecord, a: DecodedRecord, b: DecodedRecord, first: 'a' | 'b') {
    const server = { rec: base, rev: 1 };
    const pa: Phone = { id: 'a', base, rev: 1, local: a, dirty: a !== base };
    const pb: Phone = { id: 'b', base, rev: 1, local: b, dirty: b !== base };
    const order = first === 'a' ? [pa, pb] : [pb, pa];
    for (let round = 0; round < 10; round++) {
      const moved = order.map((p, i) => syncOnce(server, p, 1000 + round * 10 + i));
      if (!moved.includes(true)) {
        expect(pa.local).toEqual(pb.local);
        expect(server.rec).toEqual(pa.local);
        return server.rec;
      }
    }
    throw new Error('the phones never settled');
  }

  const write = (kind: string, data: object | null, t: number, dev: string) =>
    ({ kind, deleted: data === null, data, updated_at: t, device_id: dev }) as DecodedRecord;

  it('keeps a rename made offline when the other phone ticks it later', () => {
    const d = {
      list_id: 'l1',
      text: 'milk',
      done: false,
      assignee: null,
      due: null,
      sort_key: 'V',
    };
    const end = settle(
      write('item', d, 100, 'a'),
      write('item', { ...d, text: 'oat milk', done: true }, 200, 'a'),
      write('item', { ...d, done: true }, 300, 'b'),
      'b',
    );
    expect(end.data).toMatchObject({ text: 'oat milk', done: true });
  });

  it('whatever each changed, in whatever order, and no one-sided edit is lost', () => {
    const base: Record<string, unknown> = {
      list_id: 'l1',
      text: 'milk',
      done: false,
      assignee: null,
      due: null,
      sort_key: 'V',
    };
    // Each field: unchanged, a new value, or another one.
    const values: Record<string, unknown[]> = {
      text: ['milk', 'oat milk', 'soya milk'],
      done: [false, true],
      due: [null, '2026-11-03', '2026-11-05'],
      assignee: [null, 'a', 'b'],
      qty: [undefined, '2', null],
    };
    // A small seeded generator: the same cases every run.
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const edit = () => {
      const d = { ...base };
      for (const [k, vs] of Object.entries(values)) {
        const v = vs[rnd(vs.length)];
        if (v === undefined) delete d[k];
        else d[k] = v;
      }
      return d;
    };
    const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
    for (let n = 0; n < 2000; n++) {
      const [a, b] = [rnd(12) ? edit() : null, rnd(12) ? edit() : null];
      const [ta, tb] = [101 + rnd(4), 101 + rnd(4)];
      const wa = write('item', a, ta, 'a');
      const wb = write('item', b, tb, 'b');
      const from = write('item', base, 100, 'a');
      const ends = (['a', 'b'] as const).map((first) => settle(from, wa, wb, first));
      expect(ends[0]?.data).toEqual(ends[1]?.data);
      const end = ends[0]?.data as Record<string, unknown> | null;
      const aLast = ta > tb;
      if (!a || !b) {
        // Deleted on one side: the later write stands.
        expect(end).toEqual(aLast ? a : b);
        continue;
      }
      for (const k of Object.keys(values)) {
        const [ca, cb] = [!same(a[k], base[k]), !same(b[k], base[k])];
        const want = ca && cb ? (aLast ? a : b)[k] : ca ? a[k] : cb ? b[k] : base[k];
        expect(end?.[k], `${k}: ${JSON.stringify({ a, b, ta, tb })}`).toEqual(want);
      }
    }
  });

  it('a list deleted here and later moved there stays deleted on both', () => {
    const list = { name: 'Gifts', sort_key: 'M', private: false, icon: null, kind: 'custom' };
    for (const first of ['a', 'b'] as const) {
      const end = settle(
        write('list', list, 100, 'a'),
        write('list', null, 200, 'a'),
        write('list', { ...list, sort_key: 'V' }, 300, 'b'),
        first,
      );
      expect(end.deleted).toBe(true);
    }
  });
});
