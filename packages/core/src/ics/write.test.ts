// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { icsOccurrences, parseIcs } from './index';
import { type IcsExportEvent, icsRRule, writeIcs } from './write';

const base: IcsExportEvent = {
  uid: 'rec1',
  title: 'Dinner',
  start: '2025-03-03T19:00',
  end: '2025-03-03T20:30',
  allDay: false,
  tz: 'America/New_York',
  rrule: null,
  updatedAt: Date.UTC(2025, 0, 2, 3, 4, 5),
};

const lines = (s: string) => s.split('\r\n');
const octets = (s: string) => new TextEncoder().encode(s).length;
const unfold = (s: string) => s.replace(/\r\n /g, '');

describe('writeIcs', () => {
  it('writes the calendar envelope with CRLF endings', () => {
    const out = writeIcs([base], { name: 'Our, Plans' });
    expect(out.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(out.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    const l = lines(out);
    expect(l.slice(0, 5)).toEqual([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Ours//Ours//EN',
      'CALSCALE:GREGORIAN',
      'X-WR-CALNAME:Our\\, Plans',
    ]);
    expect(writeIcs([], { name: 'x', prodId: '-//Me//EN' })).toContain('PRODID:-//Me//EN\r\n');
  });

  it('writes timed events with TZID and no VTIMEZONE', () => {
    const out = writeIcs([{ ...base, status: 'tentative' }], { name: 'n' });
    expect(out).toContain('UID:rec1@ours\r\n');
    expect(out).toContain('DTSTAMP:20250102T030405Z\r\n');
    expect(out).toContain('LAST-MODIFIED:20250102T030405Z\r\n');
    expect(out).toContain('DTSTART;TZID=America/New_York:20250303T190000\r\n');
    expect(out).toContain('DTEND;TZID=America/New_York:20250303T203000\r\n');
    expect(out).toContain('STATUS:TENTATIVE\r\n');
    expect(out).not.toContain('VTIMEZONE');
    expect(writeIcs([{ ...base, status: 'confirmed' }], { name: 'n' })).toContain(
      'STATUS:CONFIRMED',
    );
    expect(writeIcs([base], { name: 'n' })).not.toContain('STATUS');
  });

  it('writes all-day events as VALUE=DATE', () => {
    const out = writeIcs(
      [{ ...base, allDay: true, tz: null, start: '2025-12-24', end: '2025-12-26' }],
      { name: 'n' },
    );
    expect(out).toContain('DTSTART;VALUE=DATE:20251224\r\n');
    expect(out).toContain('DTEND;VALUE=DATE:20251226\r\n');
    expect(out).not.toContain('TZID');
  });

  it('escapes TEXT and strips control characters', () => {
    const out = writeIcs(
      [
        {
          ...base,
          title: 'a\\b;c,d\ne\r\nf\u0000g\u0007h',
          location: 'Room 1; Floor 2',
          description: 'line1\nline2',
        },
      ],
      { name: 'n' },
    );
    expect(out).toContain('SUMMARY:a\\\\b\\;c\\,d\\ne\\nfgh\r\n');
    expect(out).toContain('LOCATION:Room 1\\; Floor 2\r\n');
    expect(out).toContain('DESCRIPTION:line1\\nline2\r\n');
  });

  it('passes RRULE through, stripping CR/LF', () => {
    const out = writeIcs([{ ...base, rrule: 'FREQ=WEEKLY;BYDAY=MO\r\nX-INJECT:1' }], {
      name: 'n',
    });
    expect(out).toContain('RRULE:FREQ=WEEKLY;BYDAY=MOX-INJECT:1\r\n');
    expect(out).not.toMatch(/\r\nX-INJECT/);
  });

  it('skips malformed events without throwing', () => {
    const out = writeIcs(
      [
        { ...base, uid: 'a', start: 'nope' },
        { ...base, uid: 'b', end: '2025-02-30T10:00' },
        { ...base, uid: 'c', tz: 'Bad Zone;X' },
        { ...base, uid: 'd', tz: null },
        { ...base, uid: 'e', allDay: true, tz: null, start: '2025-01-01T10:00', end: '2025-01-02' },
        { ...base, uid: 'ok' },
      ],
      { name: 'n' },
    );
    expect(out.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(out).toContain('UID:ok@ours');
  });

  describe('folding', () => {
    const check = (title: string) => {
      const out = writeIcs([{ ...base, title }], { name: 'n' });
      const l = lines(out);
      for (const line of l) expect(octets(line)).toBeLessThanOrEqual(75);
      const sum = l.filter((x) => x.startsWith(' ') || x.startsWith('SUMMARY'));
      expect(sum.length).toBeGreaterThan(1);
      // Every folded chunk must be valid UTF-8 on its own (no split characters).
      for (const line of l)
        expect(
          new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(line)),
        ).toBe(line);
      expect(unfold(out)).toContain(`SUMMARY:${title}\r\n`);
      return out;
    };

    it('folds long ASCII lines at 75 octets', () => {
      const out = check('x'.repeat(200));
      expect(lines(out).find((x) => x.startsWith('SUMMARY'))).toHaveLength(75);
    });

    it('never splits multi-byte characters', () => {
      check('é'.repeat(100));
      check('😀'.repeat(60));
      check(`${'a'.repeat(70)}😀日本語éa`.repeat(4));
    });
  });

  describe('round trip', () => {
    it('parses back to the same titles, times, locations and rrule', () => {
      const events: IcsExportEvent[] = [
        {
          ...base,
          title: 'Dinner; with, "friends" \\o/ 😀 café',
          location: "Luigi's, 5th Ave; NYC",
          description: 'Bring wine\nand cheese',
          rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=4',
          status: 'confirmed',
        },
        {
          ...base,
          uid: 'trip',
          title: 'Trip',
          allDay: true,
          tz: null,
          start: '2025-06-10',
          end: '2025-06-13',
        },
        {
          ...base,
          uid: 'long',
          title: 'Ünïcödé '.repeat(20).trim(),
          start: '2025-07-01T09:15',
          end: '2025-07-01T10:00',
          tz: 'Europe/Paris',
        },
      ];
      const cal = parseIcs(writeIcs(events, { name: 'Our Plans, 2025' }));
      expect(cal.warnings).toEqual([]);
      expect(cal.name).toBe('Our Plans, 2025');
      expect(cal.events).toHaveLength(3);

      const [dinner, trip, long] = cal.events;
      expect(dinner).toMatchObject({
        uid: 'rec1@ours',
        title: events[0]?.title,
        location: "Luigi's, 5th Ave; NYC",
        start: '2025-03-03T19:00',
        end: '2025-03-03T20:30',
        all_day: false,
        tz: 'America/New_York',
        rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=4',
        cancelled: false,
      });
      expect(trip).toMatchObject({
        title: 'Trip',
        start: '2025-06-10',
        end: '2025-06-13',
        all_day: true,
        tz: null,
        rrule: null,
      });
      expect(long).toMatchObject({
        title: events[2]?.title,
        start: '2025-07-01T09:15',
        tz: 'Europe/Paris',
      });

      const occ = icsOccurrences(cal, Date.UTC(2025, 2, 1), Date.UTC(2025, 3, 30), 'UTC');
      expect(occ.filter((o) => o.uid === 'rec1@ours')).toHaveLength(4);
    });
  });
});

describe('changed days of a series', () => {
  const weekly: IcsExportEvent = {
    ...base,
    rrule: 'FREQ=WEEKLY;COUNT=4',
    except: [
      { at: '2025-03-10T19:00', to: null },
      { at: '2025-03-17T19:00', to: { start: '2025-03-19T18:00', end: '2025-03-19T19:30' } },
    ],
  };

  it('writes skipped days as EXDATE and moved days as RECURRENCE-ID overrides', () => {
    const out = writeIcs([weekly], { name: 'Ours' });
    expect(out).toContain('EXDATE;TZID=America/New_York:20250310T190000');
    expect(out).toContain('RECURRENCE-ID;TZID=America/New_York:20250317T190000');
    expect(out.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(out.match(/UID:rec1@ours/g)).toHaveLength(2);
  });

  it('reads back as the same days', () => {
    const cal = parseIcs(writeIcs([weekly], { name: 'Ours' }));
    const occ = icsOccurrences(cal, Date.UTC(2025, 2, 1), Date.UTC(2025, 3, 30), 'UTC');
    expect(occ.map((o) => new Date(o.start).toISOString().slice(0, 16))).toEqual([
      '2025-03-04T00:00', // 7 PM New York (EST)
      '2025-03-19T22:00', // moved: 6 PM (EDT from Mar 9)
      '2025-03-24T23:00',
    ]);
  });

  it('writes all-day exceptions as dates and drops malformed ones', () => {
    const out = writeIcs(
      [
        {
          ...base,
          start: '2025-03-01',
          end: '2025-03-02',
          allDay: true,
          tz: null,
          rrule: 'FREQ=WEEKLY',
          except: [
            { at: '2025-03-08', to: null },
            { at: 'nope', to: null },
          ],
        },
      ],
      { name: 'Ours' },
    );
    expect(out).toContain('EXDATE;VALUE=DATE:20250308');
    expect(out.match(/EXDATE/g)).toHaveLength(1);
  });
});

describe('where a series ends, across the file boundary', () => {
  const days = (text: string, tz: string) =>
    icsOccurrences(parseIcs(text), Date.UTC(2026, 9, 1), Date.UTC(2027, 1, 2), tz).map(
      (o) => o.localStart,
    );
  const file = (body: string, prodid = '-//Example//EN') =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:${prodid}`,
      'BEGIN:VEVENT',
      'UID:1',
      'SUMMARY:Class',
      'DURATION:PT1H',
      body,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

  it.each([
    // The last start itself, as Outlook writes it.
    ['Europe/Berlin', '20261109T090000', 'WEEKLY', '20261130T080000Z', 4, '2026-11-30T09:00'],
    // The end of the last day where the event is, as Google writes it.
    ['Asia/Tokyo', '20261109T190000', 'WEEKLY', '20261130T145959Z', 4, '2026-11-30T19:00'],
    ['Australia/Sydney', '20261109T180000', 'WEEKLY', '20261130T125959Z', 4, '2026-11-30T18:00'],
    ['America/Los_Angeles', '20261127T060000', 'DAILY', '20261201T075959Z', 4, '2026-11-30T06:00'],
    ['UTC', '20261109T190000', 'WEEKLY', '20261130T190000Z', 4, '2026-11-30T19:00'],
  ])('reads UNTIL in UTC for an event in %s', (tz, start, freq, until, count, last) => {
    const got = days(file(`DTSTART;TZID=${tz}:${start}\r\nRRULE:FREQ=${freq};UNTIL=${until}`), tz);
    expect(got).toHaveLength(count);
    expect(got.at(-1)).toBe(last);
  });

  it.each([
    'America/Los_Angeles',
    'America/New_York',
    'Europe/London',
    'Asia/Tokyo',
    'Pacific/Kiritimati',
  ])('writes the end so an event in %s keeps its last day, and reads it back', (tz) => {
    for (const time of ['00:30', '06:00', '19:00', '23:30']) {
      const ev: IcsExportEvent = {
        ...base,
        tz,
        start: `2026-11-02T${time}`,
        end: `2026-11-02T${time}`,
        rrule: 'FREQ=WEEKLY;UNTIL=20261123T235959Z',
      };
      const out = writeIcs([ev], { name: 'Ours' });
      const want = ['02', '09', '16', '23'].map((d) => `2026-11-${d}T${time}`);
      expect(days(out, tz)).toEqual(want);
      // The same file from another app: read by the standard alone.
      expect(days(out.replace('-//Ours//Ours//EN', '-//Example//EN'), tz)).toEqual(want);
    }
  });

  it('still reads files this app wrote before, with the end on the event’s clock', () => {
    const body =
      'DTSTART;TZID=America/Los_Angeles:20261102T190000\r\nRRULE:FREQ=WEEKLY;UNTIL=20261123T235959Z';
    expect(days(file(body, '-//Ours//Ours//EN'), 'America/Los_Angeles').at(-1)).toBe(
      '2026-11-23T19:00',
    );
  });

  it('writes UNTIL in UTC, or as a date for all-day events', () => {
    const rule = 'FREQ=WEEKLY;UNTIL=20261124T235959Z;BYDAY=TU';
    const at = { start: '2026-11-03T19:00', allDay: false, tz: 'America/Los_Angeles' };
    expect(icsRRule(rule, at)).toBe('FREQ=WEEKLY;UNTIL=20261125T075959Z;BYDAY=TU');
    expect(icsRRule(rule, { start: '2026-11-03', allDay: true, tz: null })).toBe(
      'FREQ=WEEKLY;UNTIL=20261124;BYDAY=TU',
    );
  });

  it('writes “every month” from the 31st as the last day, and reads it back so', () => {
    const ev = {
      ...base,
      start: '2026-10-31T19:00',
      end: '2026-10-31T20:00',
      rrule: 'FREQ=MONTHLY',
    };
    const out = writeIcs([ev], { name: 'Ours' });
    expect(out).toContain('RRULE:FREQ=MONTHLY;BYMONTHDAY=-1\r\n');
    expect(days(out, 'America/New_York')).toEqual([
      '2026-10-31T19:00',
      '2026-11-30T19:00',
      '2026-12-31T19:00',
      '2027-01-31T19:00',
    ]);
  });

  it('keeps the meaning a bare monthly rule has in other calendars: only months with the day', () => {
    expect(days(file('DTSTART:20261031T190000Z\r\nRRULE:FREQ=MONTHLY'), 'UTC')).toEqual([
      '2026-10-31T19:00',
      '2026-12-31T19:00',
      '2027-01-31T19:00',
    ]);
  });

  it('says so when a file has days it cannot show', () => {
    const extra = parseIcs(file('DTSTART:20261031T190000Z\r\nRDATE:20261101T190000Z'));
    expect(extra.warnings).toEqual(['Event "1": extra dates (RDATE) are not shown']);
    const later = parseIcs(
      file('RECURRENCE-ID;RANGE=THISANDFUTURE:20261031T190000Z\r\nDTSTART:20261031T200000Z'),
    );
    expect(later.warnings.join()).toContain('only shown on its first day');
  });
});
