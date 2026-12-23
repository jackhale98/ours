// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Natural-language quick-add parser. Pure, dependency-free, never throws on input text.
 *
 * Documented rules:
 * - Only the FIRST date and FIRST time/range are used; later ones stay in the title.
 * - `fri` / `this fri` = next occurrence on or after today (today counts).
 *   `next fri` = the first Friday strictly after today, as in docs/prototype.html: on Tue 3 Nov
 *   `next fri` = 6 Nov; on a Friday it is the following Friday. ("Next Friday" is ambiguous
 *   in speech; the live chips under the input show the resolved date, and it is editable.)
 * - Month/day without a year that is already past rolls to next year (today itself does not).
 *   `feb 29` finds the next leap year. Invalid days (`feb 30`) are not dates.
 * - Numeric dates `11/14` (and `11/14/2027`) are read in the locale's order: month first
 *   (`ctx.dateOrder` 'MD', the default) or day first ('DM'). ISO `2026-11-14` always works.
 * - Bare hour after `at`/`from` (no am/pm): 8-11 -> am, 12 -> noon, 1-7 -> pm. Hours > 12 are 24h.
 *   A bare `H:mm` without `at` follows the same rule (`2:30` -> 14:30), unless it is written the
 *   24-hour way: a leading zero (`07:30`) or an hour over 12 (`19:00`). Bare `7` or `7.30` is
 *   not a time (it could be a number: "buy 8 eggs").
 * - A part of the day decides a bare hour next to it: `tonight at 8` and `fri evening at 8` are
 *   20:00, `tomorrow morning at 6` and `6 in the morning` are 06:00.
 * - Date ranges become several days: `sat-sun`, `fri to mon`, `dec 3-10`, `3-10 dec`,
 *   `28 dec - 3 jan`, `this weekend`. One already under way is this year's, not next year's.
 * - `for 2 hours`, `for 90 mins`, `for an hour`, `for half an hour` set the end after a time.
 * - `in 3 days`, `in 2 weeks`, `in a month`, `next week` (the start of next week, Monday unless
 *   `ctx.weekStart` says otherwise) are dates.
 * - `fri 13th` is the next Friday that is a 13th.
 * - Repeats: `every mon, wed and fri`, `every 3 days`, `every other week`, `mondays 7pm`,
 *   `every morning`. They start on the first day they fall on, and `until 20 dec` ends them.
 * - Monthly on a day: `on the 1st every month`, `every month on the 15th`, `monthly on the 3rd`,
 *   `first monday of every month`.
 * - Words that only look like days or repeats stay words: `sun cream`, `sat nav`, `the daily show`.
 * - Range meridiem: `11-1pm` -> 11:00-13:00 (start borrows the end's am/pm if that keeps
 *   start < end, otherwise the opposite one).
 * - `morning`/`afternoon`/`evening` (09:00/15:00/18:00) apply only when there is no explicit time.
 * - `tonight` (and `tomorrow night`) sets time 19:00 when no explicit time was given.
 * - Place: text after a `@` (at start or after whitespace) up to the next recognised
 *   date/time/#private/trailing-? token, or end of input. `@ 7pm` is a time.
 * - `ctx.nowTime` and `ctx.weekStart` are reserved; dates never roll by time.
 */

export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface QuickAddContext {
  today: string;
  nowTime?: string;
  weekStart?: Weekday;
  /** How numeric dates read: month first (US) or day first. Default 'MD'. */
  dateOrder?: 'MD' | 'DM';
}

export type TokenType = 'date' | 'time' | 'place' | 'privacy' | 'ask' | 'repeat';

export interface ParsedToken {
  type: TokenType;
  text: string;
  start: number;
  end: number;
}

export interface QuickAddResult {
  title: string;
  date: string | null;
  /** The last day, for a range like `sat-sun` or `dec 3-10`; null otherwise. */
  endDate: string | null;
  time: string | null;
  endTime: string | null;
  allDay: boolean;
  place: string | null;
  private: boolean;
  ask: boolean;
  /** RRULE value for "every …" phrases, e.g. FREQ=WEEKLY;BYDAY=SA; null if it doesn't repeat. */
  rrule: string | null;
  tokens: ParsedToken[];
}

interface Cand<T> {
  start: number;
  end: number;
  value: T;
}

type Ap = 'a' | 'p' | '';
interface Part {
  h: number;
  min: number;
  sep: string;
  ap: Ap;
  word: 'noon' | 'midnight' | '';
}
interface TimeVal {
  start: number;
  end: number | null;
}
interface DateVal {
  date: string;
  tonight: boolean;
  /** Last day of a range. */
  end?: string;
  /** A range that a time turns into one day: "this weekend at 8pm" is Saturday. */
  loose?: boolean;
}

const WD =
  'sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?';
const MON =
  'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const WD_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MON_KEYS = MON.split('|').map((m) => m.slice(0, 3));
const LEAD = `(?:on\\s+)?(?:(?:${WD})\\.?,?\\s+)?`;
const AP = '[ap](?:m|\\.m\\.)';
const hm = (n: number) =>
  `(?<h${n}>\\d{1,2})(?:(?<s${n}>[:.])(?<m${n}>\\d{2}))?(?:\\s*(?<a${n}>${AP}))?`;
const TIME_END = '(?![\\w]|[:.]\\d)';
/** An hour, or noon or midnight by name. */
const clock = (n: number) => `(?:${hm(n)}|(?:12\\s+)?(?<w${n}>noon|midnight))`;
/** What may follow a word for it to be about time, not part of a name ("tuesdays 6pm", "sat 5th"). */
const TIMEY =
  '(?=\\s*(?:$|[,;.?#@)])|\\s+(?:\\d|(?:at|from|until|till|to|noon|midnight|morning|afternoon|evening|night|every)(?!\\w)|[-–]))';

const RE_REL =
  /(?<!\w)(?<w>day\s+after\s+tomorrow|this(?=\s+(?:morning|afternoon|evening)(?!\w))|today|tonight|tomorrow|tmrw|tmr)(?!\w)/gi;
const RE_WD = new RegExp(`(?<!\\w)(?:(?<q>on|this|next)\\s+)?(?<w>${WD})(?!\\w)`, 'gi');
/** Four digits after a date are its year only if they could be: not "12 nov 1930" (a time). */
const YEAR = '(?:,?\\s+(?<y>20\\d{2})(?!\\d))?';
/** A birthday or anniversary may have begun last century. */
const ANY_YEAR = YEAR.replace('20', '(?:19|20)');
const mdA = (year: string) =>
  new RegExp(
    `(?<!\\w)${LEAD}(?<mo>${MON})\\.?\\s+(?<d>\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?![\\w:])${year}`,
    'gi',
  );
const mdB = (year: string) =>
  new RegExp(
    `(?<![\\w:.\\-])${LEAD}(?:the\\s+)?(?<d>\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?<mo>${MON})(?!\\w)${year}`,
    'gi',
  );
const RE_MD = [mdA(YEAR), mdB(YEAR)] as const;
const RE_MD_YEARLY = [mdA(ANY_YEAR), mdB(ANY_YEAR)] as const;
const RE_TIMEY = new RegExp(`^${TIMEY}`, 'i');
const RE_WD_DAY = new RegExp(
  `(?<!\\w)(?:on\\s+)?(?<w>${WD}),?\\s+(?:the\\s+)?(?<d>\\d{1,2})(?:st|nd|rd|th)(?!\\w)`,
  'gi',
);
/** "sat 1st birthday party": the first birthday, not the first of the month. */
const RE_NTH_THING =
  /^\s+(?:birthday|anniversary|floor|dose|jab|round|class|grade|street|st|ave|avenue|day|date|time|dance|trimester|leg|session|lesson|half|team|year|week|viewing|interview|visit|appointment)(?!\w)/i;
/** Names that begin like a day of the week. */
const RE_NOT_A_DAY: Record<string, RegExp> = {
  sun: /^\s+(?:cream|screen|block|glasses|hats?|lotion|tan|roof|shade|dress|dresses|bed|beds|loungers?|set|rise|dial|flowers?)(?!\w)/i,
  sat: /^\s+navs?(?!\w)/i,
  mon: /^\s+(?:ami|amour|cheri|cherie)(?!\w)/i,
};
const RE_ISO = /(?<![\w-])(?<y>\d{4})-(?<mo>\d{2})-(?<d>\d{2})(?![\w-])/g;
const RE_NUM = /(?<![\w/.:-])(?<a>\d{1,2})\/(?<b>\d{1,2})(?:\/(?<y>\d{2}|\d{4}))?(?![\w/])/g;
const TO = '\\s*(?:-|–|to|through|thru|until|till)\\s*';
const RE_WD_RANGE = new RegExp(`(?<!\\w)(?:from\\s+)?(?<a>${WD})${TO}(?<b>${WD})(?!\\w)`, 'gi');
const DAY1 = '(?<d1>\\d{1,2})(?:st|nd|rd|th)?';
const DAY2 = '(?<d2>\\d{1,2})(?:st|nd|rd|th)?';
const RANGE_FROM = `(?:(?:from|on)\\s+)?(?:(?<wd>${WD}),?\\s+)?`;
/** "3 to 5 dec 4": the month belongs to the day after it, so "3 to 5" is a time. */
const NOT_ITS_DAY = '(?!\\s+\\d{1,2}(?:st|nd|rd|th)?(?!\\w|[:.]|\\s*[ap]\\.?m))';
const RE_MD_RANGE = new RegExp(
  `(?<!\\w)${RANGE_FROM}(?<mo>${MON})\\.?\\s+${DAY1}\\s*(?:-|–|to)\\s*(?:(?:(?:${WD}),?\\s+)?(?<mo2>${MON})\\.?\\s+)?${DAY2}(?![\\w:])${YEAR}`,
  'gi',
);
const RE_DM_RANGE = new RegExp(
  `(?<![\\w:.-])${RANGE_FROM}(?:the\\s+)?${DAY1}\\s*(?:-|–|to)\\s*(?:the\\s+)?${DAY2}\\s+(?:of\\s+)?(?<mo>${MON})(?!\\w)${NOT_ITS_DAY}${YEAR}`,
  'gi',
);
const RE_DM_DM_RANGE = new RegExp(
  `(?<![\\w:.-])${RANGE_FROM}(?:the\\s+)?${DAY1}\\s+(?:of\\s+)?(?<mo>${MON})${TO}(?:(?:${WD}),?\\s+)?(?:the\\s+)?${DAY2}\\s+(?:of\\s+)?(?<mo2>${MON})(?!\\w)${YEAR}`,
  'gi',
);
const RE_THIS_WEEKEND = /(?<!\w)this\s+weekend(?![\w'’])/gi;
const RE_IN =
  /(?<!\w)in\s+(?<n>\d{1,3}|a|an|one|two|three|four|five|six|seven)\s+(?<u>days?|weeks?|months?)(?!\w)/gi;
const RE_NEXT_WEEK = /(?<!\w)next\s+week(?!\w)/gi;
const RE_FOR =
  /(?<!\w)for\s+(?:(?<half>half\s+an?)\s+hour|(?<n>\d{1,3}(?:\.\d)?|an?|one|two|three|four|five|six)\s*(?<u>hours?|hrs?|h|minutes?|mins?|m))(?!\w)/gi;
const NUM_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
};
const RE_TIME = new RegExp(
  `(?<![\\w:.\\-])(?<pre>(?:from|at)\\s+|@\\s*)?${clock(1)}(?:\\s*(?:-|–|to)\\s*${clock(2)})?${TIME_END}(?:\\s+(?:in\\s+the\\s+(?<post>morning|afternoon|evening)|at\\s+(?<post2>night))(?!\\w))?`,
  'gi',
);
const RE_UNTIL = new RegExp(`(?<!\\w)(?:until|till)\\s+${clock(1)}${TIME_END}`, 'gi');
const RE_DAYPART = /(?<!\w)(?<w>morning|afternoon|evening)(?!\w)/gi;
/** A part of the day right after a date: "tomorrow night", "sat morning". */
const RE_PART_AFTER = /^\s+(?<part>morning|afternoon|evening|night)(?!\w)/i;
const RE_PRIVATE = /(?<!\w)#private(?!\w)/i;
const RE_ASK = /(\?+)\s*$/;
const RE_AT = /(?:^|\s)@/;
const EDGE_WORDS = new Set(['at', 'on', 'from', 'until', 'till']);
const EDGE_PUNCT = /^[\s,;:\-–]+|[\s,;:\-–]+$/g;

// ---- calendar math on integer Y/M/D (UTC day numbers) ----

const pad = (n: number) => String(n).padStart(2, '0');
const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysIn = (y: number, m: number) =>
  m === 2 ? (isLeap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
const toDays = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 86_400_000;
const fromDays = (n: number) => {
  const dt = new Date(n * 86_400_000);
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
};
const dowOf = (n: number) => (((n % 7) + 11) % 7) as Weekday; // day 0 (1970-01-01) is a Thursday
const validYmd = (y: number, m: number, d: number) =>
  m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m);
const fmtMin = (t: number) => `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;

function parseToday(s: string): { y: number; m: number; d: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const [y, mo, d] = [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])];
  if (!m || !validYmd(y, mo, d)) throw new RangeError(`Invalid ctx.today: ${s}`);
  return { y, m: mo, d };
}

// ---- helpers ----

function scan<T>(re: RegExp, text: string, build: (m: RegExpExecArray) => T | null): Cand<T>[] {
  const out: Cand<T>[] = [];
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const value = build(m);
    if (value === null) re.lastIndex = m.index + 1;
    else out.push({ start: m.index, end: m.index + m[0].length, value });
  }
  return out;
}

const first = <T>(c: Cand<T>[]): Cand<T> | undefined =>
  [...c].sort((a, b) => a.start - b.start || b.end - a.end)[0];

const grp = (m: RegExpExecArray, k: string): string | undefined => m.groups?.[k];

function getPart(m: RegExpExecArray, n: number): Part | undefined {
  const word = grp(m, `w${n}`)?.toLowerCase();
  if (word === 'noon' || word === 'midnight')
    return { h: word === 'noon' ? 12 : 0, min: 0, sep: '', ap: '', word };
  const h = grp(m, `h${n}`);
  if (h === undefined) return undefined;
  const ap = grp(m, `a${n}`)?.[0]?.toLowerCase() ?? '';
  return {
    h: Number(h),
    min: Number(grp(m, `m${n}`) ?? 0),
    sep: grp(m, `s${n}`) ?? '',
    ap: ap === 'a' || ap === 'p' ? ap : '',
    word: '',
  };
}

const flip = (ap: Ap): Ap => (ap === 'a' ? 'p' : 'a');

function minutes(p: Part, ap: Ap, bare: boolean): number | null {
  if (p.min > 59) return null;
  if (ap) {
    if (p.h < 1 || p.h > 12) return null;
    return ((p.h % 12) + (ap === 'p' ? 12 : 0)) * 60 + p.min;
  }
  if (p.h > 23) return null;
  const h = bare && p.h >= 1 && p.h <= 7 ? p.h + 12 : p.h;
  return h * 60 + p.min;
}

/** Which half of the day a part of it is in. */
const halfOf = (part: string | undefined): Ap =>
  part === undefined ? '' : part.toLowerCase() === 'morning' ? 'a' : 'p';

/** Midnight at the end of a range is the end of the day, not its start. */
const DAY_MIN = 1440;

/** An end written without am/pm: the first time on that clock face after the start. */
function endAfter(p: Part, start: number): number | null {
  if (p.word) return p.word === 'noon' ? 720 : DAY_MIN;
  if (p.ap) return minutes(p, p.ap, false);
  if (p.h > 23 || p.min > 59) return null;
  const at = p.h * 60 + p.min;
  if (p.h > 12) return at;
  const face = at % 720;
  // Past midnight ("10 to 1"): the small hours of the next day.
  return [face, face + 720].find((x) => x > start) ?? face;
}

/** A start whose half of the day is known from the words around it. */
function inHalf(p: Part, half: Ap, end: Part | undefined): TimeVal | null {
  if (p.min > 59) return null;
  const start = ((p.h % 12) + (half === 'p' ? 12 : 0)) * 60 + p.min;
  if (!end) return { start, end: null };
  const e = endAfter(end, start);
  return e === null ? null : { start, end: e };
}

function buildTime(m: RegExpExecArray, near: Ap): TimeVal | null {
  const p1 = getPart(m, 1);
  if (!p1) return null;
  const p2 = getPart(m, 2);
  const pre = grp(m, 'pre');
  const post = halfOf(grp(m, 'post') ?? grp(m, 'post2'));
  // "@ 7" is a time only as the last word: "@ 7 Dials" is a place.
  if (pre?.startsWith('@') && !p1.ap && !p2?.ap && !p1.word && p1.sep !== ':' && !post) {
    if (!/^\s*(?:[?#]|$)/.test(m.input.slice(m.index + m[0].length))) return null;
  }
  if (p1.word) {
    const start = p1.word === 'noon' ? 720 : 0;
    return { start, end: p2 ? endAfter(p2, start) : null };
  }
  // `H:mm` without am/pm reads like "at H:mm" unless written the 24-hour way
  // (`07:30`, `19:00`): "Haircut 2:30" is in the afternoon (review 0009, P-9).
  const h1 = grp(m, 'h1') ?? '';
  const written24 = h1.length === 2 && h1.startsWith('0');
  const isClock = p1.sep === ':' && !p1.ap && !written24;
  const bare = pre !== undefined || isClock;
  if (!p1.ap && !p2?.ap && !p2?.word && pre === undefined && p1.sep !== ':' && !post) return null;
  // "tonight at 8", "8 in the morning", "9 to noon": the words say which half.
  if (!p1.ap && !p2?.ap && p1.h >= 1 && p1.h <= 11 && !written24) {
    const ends: Ap = p2?.word === 'noon' ? 'a' : p2?.word === 'midnight' ? 'p' : '';
    const half = post || near || ends;
    if (half) return inHalf(p1, half, p2);
  }
  if (p2?.word) {
    const start = minutes(p1, p1.ap, bare);
    return start === null ? null : { start, end: endAfter(p2, start) };
  }
  const opts = (own: Ap, other: Ap): Ap[] =>
    own ? [own] : other ? [other, flip(other), ''] : [''];
  const starts = opts(p1.ap, p2?.ap ?? '');
  const ends: Ap[] = p2 ? opts(p2.ap, p1.ap) : [''];
  let fallback: TimeVal | null = null;
  for (const s of starts) {
    for (const e of ends) {
      const sv = minutes(p1, s, bare);
      const ev = p2 ? minutes(p2, e, bare) : null;
      if (sv === null || (p2 && ev === null)) continue;
      const val = { start: sv, end: ev };
      if (ev === null || sv < ev) return val;
      fallback ??= val;
    }
  }
  if (fallback?.end != null && fallback.end <= fallback.start && !p2?.ap && fallback.end < 720) {
    fallback.end += 720; // bare range like `from 7 to 9`: end is the same half-day
  }
  return fallback;
}

function buildDate(m: RegExpExecArray, t: { y: number; m: number; d: number }): string | null {
  const mo = MON_KEYS.indexOf((grp(m, 'mo') ?? '').slice(0, 3).toLowerCase()) + 1;
  const d = Number(grp(m, 'd'));
  const year = grp(m, 'y');
  if (year !== undefined) {
    return validYmd(Number(year), mo, d) ? `${year}-${pad(mo)}-${pad(d)}` : null;
  }
  const todayN = toDays(t.y, t.m, t.d);
  for (let y = t.y; y <= t.y + 8; y++) {
    if (validYmd(y, mo, d) && toDays(y, mo, d) >= todayN) return `${pad(y)}-${pad(mo)}-${pad(d)}`;
  }
  return null;
}

function findDates(
  text: string,
  t: { y: number; m: number; d: number },
  order: 'MD' | 'DM' = 'MD',
  weekStart?: Weekday,
  yearly = false,
) {
  const todayN = toDays(t.y, t.m, t.d);
  const out: Cand<DateVal>[] = [];
  const add = (c: Cand<string>[]) => {
    for (const x of c) out.push({ ...x, value: { date: x.value, tonight: false } });
  };
  out.push(
    ...scan(RE_REL, text, (m) => {
      const w = (grp(m, 'w') ?? '').toLowerCase();
      const plus = w.startsWith('day') ? 2 : w.startsWith('tom') || w.startsWith('tm') ? 1 : 0;
      return { date: fromDays(todayN + plus), tonight: w === 'tonight' };
    }),
  );
  add(
    scan(RE_WD, text, (m) => {
      const w = (grp(m, 'w') ?? '').toLowerCase();
      if (RE_NOT_A_DAY[w]?.test(text.slice(m.index + m[0].length, m.index + m[0].length + 20)))
        return null;
      const target = wdIndex(w);
      const delta = (target - dowOf(todayN) + 7) % 7;
      const plus = grp(m, 'q')?.toLowerCase() === 'next' && delta === 0 ? 7 : 0;
      return fromDays(todayN + delta + plus);
    }),
  );
  for (const re of yearly ? RE_MD_YEARLY : RE_MD) add(scan(re, text, (m) => buildDate(m, t)));
  add(
    scan(RE_WD_DAY, text, (m) => {
      const rest = text.slice(m.index + m[0].length, m.index + m[0].length + 20);
      if (RE_NTH_THING.test(rest)) return null;
      // Followed by a word it might count something else, so only if it's soon.
      const within = RE_TIMEY.test(text.slice(m.index + m[0].length)) ? 400 : 45;
      const [w, d] = [wdIndex(grp(m, 'w') ?? ''), Number(grp(m, 'd'))];
      for (let n = todayN; n <= todayN + within; n++)
        if (dowOf(n) === w && Number(fromDays(n).slice(8)) === d) return fromDays(n);
      return null;
    }),
  );
  add(
    scan(RE_ISO, text, (m) => {
      const [y, mo, d] = [Number(grp(m, 'y')), Number(grp(m, 'mo')), Number(grp(m, 'd'))];
      return validYmd(y, mo, d) ? `${grp(m, 'y')}-${pad(mo)}-${pad(d)}` : null;
    }),
  );
  // 11/14 or 14/11, by the locale's order; a past date without a year is next year's.
  add(
    scan(RE_NUM, text, (m) => {
      const [a, b] = [Number(grp(m, 'a')), Number(grp(m, 'b'))];
      const [mo, d] = order === 'DM' ? [b, a] : [a, b];
      const yy = grp(m, 'y');
      if (yy !== undefined) {
        const y = yy.length === 2 ? 2000 + Number(yy) : Number(yy);
        return validYmd(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
      }
      return nextYmd(mo, d, t);
    }),
  );
  // "in 3 days", "in 2 weeks", "next week"
  add(
    scan(RE_IN, text, (m) => {
      const raw = (grp(m, 'n') ?? '').toLowerCase();
      const n = NUM_WORDS[raw] ?? Number(raw);
      if (!Number.isFinite(n) || n < 1) return null;
      const unit = (grp(m, 'u') ?? '').toLowerCase();
      if (unit.startsWith('m')) {
        const [y, mo] = [t.y + Math.floor((t.m - 1 + n) / 12), ((t.m - 1 + n) % 12) + 1];
        return fromDays(toDays(y, mo, Math.min(t.d, daysIn(y, mo))));
      }
      return fromDays(todayN + n * (unit.startsWith('w') ? 7 : 1));
    }),
  );
  add(
    scan(RE_NEXT_WEEK, text, () => {
      const start = weekStart ?? 1;
      const delta = (start - dowOf(todayN) + 7) % 7 || 7;
      return fromDays(todayN + delta);
    }),
  );
  // "last friday of the month", "first monday of next month"
  add(
    scan(RE_NTH_OF_MONTH, text, (m) => {
      const nth = nthOf(grp(m, 'nth'));
      const day = wdIndex(grp(m, 'w') ?? '');
      return nextNth(nth, day, t, grp(m, 'q')?.toLowerCase() === 'next' ? 1 : 0);
    }),
  );
  // Ranges: "sat-sun", "fri to mon", "dec 3-10", "3-10 dec"
  out.push(
    ...scan(RE_WD_RANGE, text, (m) => {
      const a = wdIndex(grp(m, 'a') ?? '');
      const b = wdIndex(grp(m, 'b') ?? '');
      if (a < 0 || b < 0) return null;
      const s = todayN + ((a - dowOf(todayN) + 7) % 7);
      const e = s + ((b - a + 7) % 7 || 7);
      return { date: fromDays(s), end: fromDays(e), tonight: false };
    }),
    ...scan(RE_MD_RANGE, text, (m) => monthRange(m, t)),
    ...scan(RE_DM_RANGE, text, (m) => monthRange(m, t)),
    ...scan(RE_DM_DM_RANGE, text, (m) => monthRange(m, t)),
    // "this weekend": what is left of it, on the day itself.
    ...scan(RE_THIS_WEEKEND, text, () => {
      const dow = dowOf(todayN);
      if (dow === 0) return { date: fromDays(todayN), tonight: false };
      const sat = todayN + 6 - dow;
      return { date: fromDays(sat), end: fromDays(sat + 1), tonight: false, loose: true };
    }),
  );
  return out;
}

/** The next month/day on or after today (rolling to a later year), or null if never valid. */
function nextYmd(mo: number, d: number, t: { y: number; m: number; d: number }): string | null {
  const todayN = toDays(t.y, t.m, t.d);
  for (let y = t.y; y <= t.y + 8; y++) {
    if (validYmd(y, mo, d) && toDays(y, mo, d) >= todayN) return `${pad(y)}-${pad(mo)}-${pad(d)}`;
  }
  return null;
}

function monthRange(m: RegExpExecArray, t: { y: number; m: number; d: number }): DateVal | null {
  const monthOf = (w: string) => MON_KEYS.indexOf(w.slice(0, 3).toLowerCase()) + 1;
  const mo = monthOf(grp(m, 'mo') ?? '');
  const mo2 = grp(m, 'mo2') ? monthOf(grp(m, 'mo2') ?? '') : mo;
  const [d1, d2] = [Number(grp(m, 'd1')), Number(grp(m, 'd2'))];
  if (!mo || !mo2) return null;
  // "dec 28 - jan 3": the end is in the next year.
  const over = mo2 < mo ? 1 : 0;
  const todayN = toDays(t.y, t.m, t.d);
  const year = grp(m, 'y');
  const wd = grp(m, 'wd');
  // Without a year, the first one not over yet: a trip under way is this one.
  const from = year ? Number(year) - over : t.y - over;
  for (let y = from; y <= (year ? from : t.y + 8); y++) {
    if (!validYmd(y, mo, d1) || !validYmd(y + over, mo2, d2)) continue;
    const [start, end] = [toDays(y, mo, d1), toDays(y + over, mo2, d2)];
    // "sat 7 to 9 dec": not a Saturday, so that is a day and then a time.
    if (end <= start || (wd && dowOf(start) !== wdIndex(wd))) return null;
    if (year || end >= todayN) return { date: fromDays(start), end: fromDays(end), tonight: false };
  }
  return null;
}

/** Times in the text; `near` is the half of the day the date's own words name, if any. */
const findTimes = (text: string, near: Ap): Cand<TimeVal>[] =>
  scan(RE_TIME, text, (m) => buildTime(m, near));

function findDayparts(text: string): Cand<TimeVal>[] {
  const at = { morning: 540, afternoon: 900, evening: 1080 };
  return scan(RE_DAYPART, text, (m) => {
    const w = (grp(m, 'w') ?? '').toLowerCase() as keyof typeof at;
    return { start: at[w], end: null };
  });
}

function findPlace(
  input: string,
  /** The input without the times in it: the "@" of "@ 7pm" isn't a place. */
  untimed: string,
  stops: number[],
): { token: ParsedToken; place: string } | undefined {
  const at = RE_AT.exec(untimed);
  if (!at) return undefined;
  const atIdx = at.index + at[0].length - 1;
  let from = atIdx + 1;
  while (from < input.length && /\s/.test(input.charAt(from))) from++;
  const limit = Math.min(input.length, ...stops.filter((s) => s >= from));
  const text = input.slice(from, limit).trimEnd();
  if (!text) return undefined;
  const end = from + text.length;
  return {
    token: { type: 'place', text: input.slice(atIdx, end), start: atIdx, end },
    place: text,
  };
}

const RRULE_DAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const wdIndex = (w: string): number => WD_KEYS.indexOf(w.slice(0, 3).toLowerCase());
const AND = '(?:\\s*(?:,|&|\\+|/)\\s*(?:and\\s+)?|\\s+and\\s+|\\s+)';
const NTH = '1st|first|2nd|second|3rd|third|4th|fourth|last';

const RE_REPEAT_DAYS = new RegExp(
  `(?<!\\w)every\\s+(?<other>(?:other|2nd|second)\\s+)?(?:(?<from>${WD})\\s*(?:-|–|to|through|thru)\\s*(?<to>${WD})|(?<days>(?:${WD})s?(?:${AND}(?:${WD})s?(?!\\w))*))(?!\\w)`,
  'i',
);
/** "tuesdays 6pm", "mondays and thursdays at 7": full names, next to a time or at the end. */
const WD_PLURAL = '(?:sun|mon|tues|wednes|thurs|fri|satur)days';
const RE_PLURAL_DAYS = new RegExp(
  `(?<!\\w)(?:on\\s+)?(?<days>${WD_PLURAL}(?:${AND}${WD_PLURAL})*)(?!\\w)${TIMEY}`,
  'i',
);
const RE_EVERY_N =
  /(?<!\w)(?:every|each)\s+(?:(?<n>\d{1,3}|other|2nd|second|3rd|third|two|three|four|five|six|seven)\s+)?(?<u>day|week|month|year)s?(?!\w)/i;
const UNIT_FREQ: Record<string, string> = {
  day: 'DAILY',
  week: 'WEEKLY',
  month: 'MONTHLY',
  year: 'YEARLY',
};
const EVERY_N: Record<string, number> = { other: 2, '2nd': 2, second: 2, '3rd': 3, third: 3 };
const REPEATS: [RegExp, string, number[]?][] = [
  [
    /(?<!\w)(?:every\s+weekday|weekdays)(?!\w)/i,
    'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    [1, 2, 3, 4, 5],
  ],
  [/(?<!\w)(?:every\s+weekend|weekends)(?!\w)/i, 'FREQ=WEEKLY;BYDAY=SA,SU', [6, 0]],
  // "every morning": the part of the day is read with it, below.
  [/(?<!\w)every(?=\s+(?:morning|afternoon|evening|night)(?!\w))/i, 'FREQ=DAILY'],
  // Not a programme or a paper: "watch the daily show 9pm".
  [
    /(?<!\w)daily(?!\w)(?!\s+(?:show|mail|mirror|express|telegraph|star|beast|planet|specials?)(?!\w))/i,
    'FREQ=DAILY',
  ],
  [/(?<!\w)(?:fortnightly|biweekly)(?!\w)/i, 'FREQ=WEEKLY;INTERVAL=2'],
  [/(?<!\w)weekly(?!\w)/i, 'FREQ=WEEKLY'],
  [/(?<!\w)monthly(?!\w)/i, 'FREQ=MONTHLY'],
  [/(?<!\w)(?:yearly|annually)(?!\w)/i, 'FREQ=YEARLY'],
];

const ORD = '(?<d>\\d{1,2})(?:st|nd|rd|th)?';
const RE_MONTH_DAY = new RegExp(
  [
    `(?:on\\s+)?the\\s+${ORD.replace('<d>', '<d1>')}\\s+(?:of\\s+)?(?:every|each)\\s+month`,
    `(?:every|each)\\s+month\\s+on\\s+the\\s+${ORD.replace('<d>', '<d2>')}`,
    `monthly\\s+on\\s+the\\s+${ORD.replace('<d>', '<d3>')}`,
  ]
    .map((x) => `(?<!\\w)${x}(?!\\w)`)
    .join('|'),
  'i',
);
/** "first monday of every month", "every month on the last friday". */
const RE_MONTH_NTH = [
  `(?:(?:on\\s+)?the\\s+|every\\s+)?(?<nth>${NTH})\\s+(?<w>${WD})\\s+(?:(?:of|in)\\s+)?(?:every|each)\\s+month`,
  `every\\s+(?<nth>${NTH})\\s+(?<w>${WD})\\s+(?:of|in)\\s+(?:the|a)\\s+month`,
  `(?:(?:every|each)\\s+month|monthly)\\s+on\\s+the\\s+(?<nth>${NTH})\\s+(?<w>${WD})`,
].map((x) => new RegExp(`(?<!\\w)${x}(?!\\w)`, 'i'));
const RE_NTH_OF_MONTH = new RegExp(
  `(?<!\\w)(?:on\\s+)?(?:the\\s+)?(?<nth>${NTH})\\s+(?<w>${WD})\\s+(?:of|in)\\s+(?<q>the|this|next)\\s+month(?!\\w)`,
  'gi',
);

/** 1 to 4, or -1 for the last. */
const nthOf = (w = ''): number =>
  ({ '1st': 1, first: 1, '2nd': 2, second: 2, '3rd': 3, third: 3, '4th': 4, fourth: 4 })[
    w.toLowerCase()
  ] ?? -1;

/** The nth of a weekday in a month, from today on, `skip` months ahead at least. */
function nextNth(
  nth: number,
  day: number,
  t: { y: number; m: number; d: number },
  skip = 0,
): string {
  for (let k = skip; ; k++) {
    const y = t.y + Math.floor((t.m - 1 + k) / 12);
    const mo = ((t.m - 1 + k) % 12) + 1;
    const from = toDays(y, mo, 1);
    const last = toDays(y, mo, daysIn(y, mo));
    const n =
      nth > 0
        ? from + ((day - dowOf(from) + 7) % 7) + (nth - 1) * 7
        : last - ((dowOf(last) - day + 7) % 7);
    if (n >= toDays(t.y, t.m, t.d)) return fromDays(n);
  }
}

interface Repeat {
  start: number;
  end: number;
  rrule: string;
  /** The weekdays it falls on, if it names them. */
  days?: number[];
  /** It names a day, so it starts on one; otherwise it can start today. */
  named?: boolean;
  monthDay?: number;
  nth?: { nth: number; day: number };
}

/** "every …" phrases: the rule, where it is, and the days it names (if any). */
function findRepeat(text: string): Repeat | null {
  const at = (m: RegExpExecArray) => ({ start: m.index, end: m.index + m[0].length });
  for (const re of RE_MONTH_NTH) {
    const m = re.exec(text);
    if (!m) continue;
    const nth = nthOf(m.groups?.nth);
    const day = wdIndex(m.groups?.w ?? '');
    return { ...at(m), rrule: `FREQ=MONTHLY;BYDAY=${nth}${RRULE_DAY[day]}`, nth: { nth, day } };
  }
  const md = RE_MONTH_DAY.exec(text);
  if (md) {
    const d = Number(md.groups?.d1 ?? md.groups?.d2 ?? md.groups?.d3);
    if (d >= 1 && d <= 31) return { ...at(md), rrule: `FREQ=MONTHLY;BYMONTHDAY=${d}`, monthDay: d };
  }
  const m = RE_REPEAT_DAYS.exec(text) ?? RE_PLURAL_DAYS.exec(text);
  if (m) {
    const [a, b] = [wdIndex(m.groups?.from ?? ''), wdIndex(m.groups?.to ?? '')];
    const days = m.groups?.from
      ? [0, 1, 2, 3, 4, 5, 6].slice(0, ((b - a + 7) % 7) + 1).map((i) => (a + i) % 7)
      : (m.groups?.days ?? '')
          .split(/[^a-z]+/i)
          .map(wdIndex)
          .filter((d) => d >= 0);
    const byday = [...new Set(days)]
      .sort((x, y) => ((x + 6) % 7) - ((y + 6) % 7))
      .map((d) => RRULE_DAY[d])
      .join(',');
    const every = m.groups?.other ? 'INTERVAL=2;' : '';
    return { ...at(m), rrule: `FREQ=WEEKLY;${every}BYDAY=${byday}`, days, named: true };
  }
  for (const [re, rrule, days] of REPEATS.slice(0, 3)) {
    const x = re.exec(text);
    if (x) return { ...at(x), rrule, ...(days ? { days } : {}) };
  }
  const n = RE_EVERY_N.exec(text);
  const word = (n?.groups?.n ?? '1').toLowerCase();
  const every = EVERY_N[word] ?? NUM_WORDS[word] ?? Number(word);
  if (n && every >= 1) {
    const freq = UNIT_FREQ[(n.groups?.u ?? '').toLowerCase()];
    return { ...at(n), rrule: `FREQ=${freq}${every > 1 ? `;INTERVAL=${every}` : ''}` };
  }
  for (const [re, rrule] of REPEATS.slice(3)) {
    const x = re.exec(text);
    if (x) return { ...at(x), rrule };
  }
  return null;
}

function cleanTitle(raw: string): string {
  let s = raw.replace(/\s+/g, ' ').replace(EDGE_PUNCT, '');
  const words = s.split(' ').filter(Boolean);
  while (words.length > 1 && EDGE_WORDS.has((words[0] ?? '').toLowerCase())) words.shift();
  while (words.length > 1 && EDGE_WORDS.has((words[words.length - 1] ?? '').toLowerCase())) {
    words.pop();
  }
  s = words.join(' ').replace(EDGE_PUNCT, '');
  return s;
}

export function parseQuickAdd(input: string, ctx: QuickAddContext): QuickAddResult {
  const t = parseToday(ctx.today);
  const tokens: ParsedToken[] = [];
  const push = (type: TokenType, c: { start: number; end: number }) =>
    tokens.push({ type, text: input.slice(c.start, c.end), start: c.start, end: c.end });
  const stops: number[] = [];

  // What has been read is masked, so it isn't read again as something else.
  // Not with spaces: "from" would then reach across it to a time.
  const blank = (s: string, c: { start: number; end: number }) =>
    s.slice(0, c.start) + '\u0001'.repeat(c.end - c.start) + s.slice(c.end);

  // "every …" first; it is masked so "every saturday" isn't also "this saturday"
  const repeat = findRepeat(input);
  const unrepeated = repeat ? blank(input, repeat) : input;
  if (repeat) stops.push(repeat.start);

  // A part of the day right after the repeat or the date belongs to it:
  // "every sat morning at 8", "tomorrow night".
  const partAfter = (c: { end: number } | null | undefined) => {
    const m = c ? RE_PART_AFTER.exec(input.slice(c.end)) : null;
    const part = m?.groups?.part?.toLowerCase();
    return c && m && part
      ? {
          of: c,
          part,
          end: c.end + m[0].length,
          timey: RE_TIMEY.test(input.slice(c.end + m[0].length)),
        }
      : null;
  };

  const yearly = !!repeat?.rrule.startsWith('FREQ=YEARLY');
  let dates = findDates(unrepeated, t, ctx.dateOrder, ctx.weekStart, yearly);
  // "every sat until 20 dec": that date ends the repeat, it doesn't start it.
  let until: Cand<DateVal> | undefined;
  if (repeat) {
    const before = (c: Cand<DateVal>) =>
      /(?:^|\s)(?:until|till|til)\s+$/i.exec(unrepeated.slice(Math.max(0, c.start - 12), c.start));
    until = first(dates.filter((c) => before(c)));
    if (until) {
      const u = until;
      const word = before(u)?.[0] ?? '';
      dates = dates.filter((c) => c.end <= u.start || c.start >= u.end);
      until = { ...u, start: u.start - word.trimStart().length };
    }
  }
  const dateTok = first(dates);
  stops.push(...dates.map((d) => d.start));
  let masked = unrepeated;
  if (dateTok) masked = blank(masked, dateTok);
  if (until) {
    masked = blank(masked, until);
    stops.push(until.start);
  }

  const near = partAfter(dateTok) ?? partAfter(repeat);
  const half = halfOf(near?.part) || (dateTok?.value.tonight ? 'p' : '');
  const times = findTimes(masked, half);
  const explicit = first(times);
  // "fri night", "tomorrow morning at 6": the words are used up, unless they
  // start a name ("sat afternoon tea 2pm", "fri night shift").
  if (near?.timey && (explicit || near.part === 'night')) {
    masked = blank(masked, { start: near.of.end, end: near.end });
    near.of.end = near.end;
  }
  if (repeat) push('repeat', repeat);
  if (dateTok) push('date', dateTok);

  const parts = findDayparts(masked);
  stops.push(...times.map((x) => x.start), ...parts.map((x) => x.start));
  const timeTok = explicit ?? first(parts);
  let time: number | null = null;
  let end: number | null = null;
  if (timeTok) {
    push('time', timeTok);
    time = timeTok.value.start;
    end = timeTok.value.end;
    if (end === null) {
      const untils = scan(RE_UNTIL, masked, (m) => {
        const p = getPart(m, 1);
        const v = !p ? null : p.word ? endAfter(p, 0) : minutes(p, p.ap, true);
        if (v === null || timeTok.end > (m.index ?? 0)) return null;
        return v <= (time ?? 0) && !p?.ap && v + 720 < 1440 ? v + 720 : v;
      });
      stops.push(...untils.map((x) => x.start));
      const u = first(untils);
      if (u) {
        push('time', u);
        end = u.value;
      }
    }
    if (end === null) {
      const fors = scan(RE_FOR, masked, (m) => {
        if (timeTok.end > (m.index ?? 0)) return null;
        if (grp(m, 'half')) return 30;
        const raw = (grp(m, 'n') ?? '').toLowerCase();
        const n = NUM_WORDS[raw] ?? Number(raw);
        if (!Number.isFinite(n) || n <= 0) return null;
        const mins = (grp(m, 'u') ?? '').toLowerCase().startsWith('h') ? n * 60 : n;
        return mins > 0 && mins <= 24 * 60 ? Math.round(mins) : null;
      });
      const f = first(fors);
      if (f && time !== null) {
        stops.push(f.start);
        push('time', f);
        end = (time + f.value) % (24 * 60);
      }
    }
  }

  const priv = RE_PRIVATE.exec(input);
  const askM = RE_ASK.exec(input);
  if (priv) stops.push(priv.index);
  if (askM) stops.push(askM.index);
  const untimed = explicit ? blank(input, explicit) : input;
  const placeRes = findPlace(input, untimed, stops);
  if (placeRes) tokens.push(placeRes.token);
  if (priv) push('privacy', { start: priv.index, end: priv.index + priv[0].length });
  if (askM) push('ask', { start: askM.index, end: askM.index + (askM[1] ?? '').length });

  if (time === null && (dateTok?.value.tonight || (near?.part === 'night' && near.timey)))
    time = 19 * 60;
  const todayN = toDays(t.y, t.m, t.d);
  let date = dateTok?.value.date ?? null;
  // "every tue and thu" with no date starts on the next of those days (today
  // counts); "weekdays" typed on one can start today, and on a Saturday, Monday.
  if (!date && repeat?.days?.length) {
    const wait = Math.min(...repeat.days.map((d) => (d - dowOf(todayN) + 7) % 7));
    if (repeat.named || wait > 0) date = fromDays(todayN + wait);
  }
  if (!date && repeat?.nth) date = nextNth(repeat.nth.nth, repeat.nth.day, t);
  // "on the 1st every month" starts on the next 1st (today counts).
  if (!date && repeat?.monthDay) {
    for (let k = 0; k < 24 && !date; k++) {
      const y = t.y + Math.floor((t.m - 1 + k) / 12);
      const mo = ((t.m - 1 + k) % 12) + 1;
      if (validYmd(y, mo, repeat.monthDay) && (k > 0 || repeat.monthDay >= t.d))
        date = `${pad(y)}-${pad(mo)}-${pad(repeat.monthDay)}`;
    }
  }
  let rrule = repeat?.rrule ?? null;
  const lastDay = until?.value.end ?? until?.value.date;
  if (rrule && until && lastDay && lastDay >= (date ?? ctx.today)) {
    rrule += `;UNTIL=${lastDay.replace(/-/g, '')}T235959Z`;
    push('repeat', until);
  }

  tokens.sort((a, b) => a.start - b.start);
  let rest = '';
  let cur = 0;
  for (const tok of tokens) {
    rest += `${input.slice(cur, tok.start)} `;
    cur = tok.end;
  }
  rest += input.slice(cur);

  const range = dateTok?.value;
  return {
    title: cleanTitle(rest),
    date,
    endDate: (range?.loose && time !== null ? null : range?.end) ?? null,
    time: time === null ? null : fmtMin(time),
    endTime: end === null ? null : fmtMin(end % DAY_MIN),
    allDay: dateTok !== undefined && time === null,
    place: placeRes?.place ?? null,
    private: priv !== null,
    ask: askM !== null,
    rrule,
    tokens,
  };
}
