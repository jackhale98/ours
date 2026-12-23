// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The front page: what Ours does for a couple first, then how it keeps it
 * private. The pictures are drawn in HTML and CSS (no screenshots), so they
 * follow light and dark mode, stay sharp and add no requests. They are
 * decorative (aria-hidden); the text next to each one says what it shows.
 *
 * The page uses the app's two inks (docs/adr/0017-two-inks.md): one per
 * person, and the deep colour they make together for what's shared.
 */
import { APP_NAME, HAS_API } from './config';
import { LogoMark } from './Logo';

type Who = 'a' | 'b' | 'both';

/** Two people's plans as two circles; what they share is where they overlap. */
function Overlap() {
  return (
    <div class="ov" aria-hidden="true">
      <div class="ov-c a">
        {/* The lens: the second circle again, seen only through the first. */}
        <i class="ov-lens" />
        <ul class="ov-t">
          <li class="ov-name">Sam</li>
          <li>Dentist, Tuesday</li>
          <li>Book club</li>
          <li>Gym at 7</li>
        </ul>
      </div>
      <div class="ov-c b">
        <ul class="ov-t">
          <li class="ov-name">Alex</li>
          <li>Late shift</li>
          <li>Yoga, Thursday</li>
          <li>Climbing</li>
        </ul>
      </div>
      <ul class="ov-t ov-both">
        <li class="ov-name">Ours</li>
        <li>Farmers market</li>
        <li>Dinner on Sunday</li>
        <li>23 days to Lisbon</li>
      </ul>
    </div>
  );
}

interface Block {
  t: string;
  at: string;
  who: Who;
  /** Hours from 8 AM, and how long. */
  from: number;
  len: number;
  mode?: 'open' | 'masked';
}
const WEEK: { d: string; free?: boolean; ev: Block[] }[] = [
  {
    d: 'Mon',
    ev: [
      { t: 'Gym', at: '8 AM', who: 'a', from: 0, len: 1.9 },
      { t: 'Late shift', at: '3 PM', who: 'b', from: 7, len: 7 },
    ],
  },
  { d: 'Tue', free: true, ev: [{ t: 'Dentist', at: '4:30 PM', who: 'a', from: 7.5, len: 1.9 }] },
  {
    d: 'Wed',
    ev: [
      { t: 'Busy', at: '12 PM', who: 'b', from: 4, len: 2, mode: 'masked' },
      { t: 'Date night', at: '7 PM', who: 'both', from: 11, len: 3 },
    ],
  },
  {
    d: 'Thu',
    ev: [
      { t: 'Yoga', at: '8 AM', who: 'b', from: 0, len: 1.9 },
      { t: 'Book club', at: '7 PM', who: 'a', from: 11, len: 2.2 },
    ],
  },
  { d: 'Fri', ev: [{ t: 'Climbing', at: '6 PM', who: 'b', from: 10, len: 2.4 }] },
  {
    d: 'Sat',
    free: true,
    ev: [{ t: 'Farmers market', at: '9:30 AM', who: 'both', from: 1.5, len: 3 }],
  },
  {
    d: 'Sun',
    ev: [{ t: 'Dinner at my parents’?', at: '6 PM', who: 'both', from: 10, len: 3, mode: 'open' }],
  },
];

/** A week in the app: whose plan is whose, and the evenings nobody has taken. */
function WeekPreview() {
  return (
    <div class="wk-p" aria-hidden="true">
      {WEEK.map((day) => (
        <div class="wk-d" key={day.d}>
          <b>{day.d}</b>
          <div class="wk-col">
            {day.free && <span class="wk-free">Both free</span>}
            {day.ev.map((e) => (
              <span
                class={`wk-ev ${e.who}${e.mode ? ` ${e.mode}` : ''}`}
                style={{ '--from': e.from, '--len': e.len }}
                key={e.t}
              >
                {e.t}
                <small>{e.at}</small>
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** What a line typed into the app turns into. */
function Said({ parts }: { parts: [said: string, means?: string][] }) {
  return (
    <p class="said" aria-hidden="true">
      {parts.map(([said, means]) => (
        <span key={said}>
          {said}
          {means && <small>{means}</small>}
        </span>
      ))}
    </p>
  );
}

/** The demo's Home list: who's on what, due dates and repeats that take turns. */
function ListPreview() {
  const items: [string, string, 'a' | 'b' | null][] = [
    ['Take out the bins', 'Every Monday, taking turns', 'a'],
    ['Water the plants', 'Due today', null],
    ['Return library books', '', 'b'],
    ['Book furnace service', '', 'a'],
  ];
  return (
    <ul class="ld-list" aria-hidden="true">
      {items.map(([text, sub, who]) => (
        <li key={text}>
          <span class="ld-box" />
          <span class="ld-what">
            {text}
            {sub && <small>{sub}</small>}
          </span>
          <span class={`ld-av ${who ?? 'none'}`}>
            {who === 'a' ? 'S' : who === 'b' ? 'A' : '+'}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The same three things, as you see them and as the server does. */
function SealedPreview() {
  const rows: [string, string, string][] = [
    ['Dinner at my parents’, Sunday 6 PM', 'k7Qx2vZr9LmTf0Yw', 'Tue 4:41 PM'],
    ['Ring for Alex: size 7, ask Priya', 'c1HsPz83nBqWjE5d', 'Tue 9:12 PM'],
    ['Can we keep Sunday morning slow?', 'yR4uNtVa6KoXg2Mi', 'Wed 7:55 AM'],
  ];
  return (
    <div class="seal" aria-hidden="true">
      <div class="seal-h">
        <span>On your phones</span>
        <span>On our server</span>
      </div>
      {rows.map(([mine, sealed, when]) => (
        <div class="seal-r" key={sealed}>
          <span>{mine}</span>
          <span>
            <code>{sealed}…</code>
            <small>about 1 KB, changed {when}</small>
          </span>
        </div>
      ))}
    </div>
  );
}

function Cta() {
  return (
    <div class="cta">
      {HAS_API && (
        <a class="btn primary big" href="#start">
          Get started, free
        </a>
      )}
      <a class={HAS_API ? 'btn big' : 'btn primary big'} href="#demo">
        Try the demo
      </a>
    </div>
  );
}

export function Landing() {
  return (
    <>
      <a class="skip-link" href="#main">
        Skip to content
      </a>
      <header class="lp-wrap lp-nav">
        <span class="logo">
          <LogoMark />
          {APP_NAME.toLowerCase()}
        </span>
        <a class="lp-link" href="https://github.com/jackhale98/ours">
          Source code
        </a>
      </header>
      <main id="main">
        <section class="lp-wrap lp-hero" aria-labelledby="lp-h1">
          <div class="lp-copy">
            <h1 id="lp-h1">The shared planner for the two of you.</h1>
            <p class="lp-lede">
              See both your weeks in one place, ask before you book, split the chores fairly and
              check in once a week. No more “wait, was that this Saturday?”
            </p>
            <Cta />
            <p class="lp-fine">
              Free and open source. No ads, no tracking, and end-to-end encrypted, so nobody else
              can read it. That includes us.
            </p>
          </div>
          <Overlap />
        </section>

        <section class="lp-wrap lp-sec" aria-labelledby="lp-s1">
          <div class="lp-split">
            <h2 id="lp-s1" class="lp-h2">
              Find the time, without the back and forth
            </h2>
            <p>
              Each of you has a colour. What you share is printed in both, so the plans that are
              yours together are the first thing you see. Ours points out the evenings you’re both
              free, and your work calendar can join in as busy blocks.
            </p>
          </div>
          <WeekPreview />
        </section>

        <section class="lp-ink" aria-labelledby="lp-type">
          <div class="lp-wrap">
            <h2 id="lp-type" class="lp-h2">
              Type it the way you’d say it
            </h2>
            <Said
              parts={[
                ['dinner', 'the plan'],
                ['fri 7:30pm', 'this Friday, 7:30 PM'],
                ['@ Vic’s', 'the place'],
              ]}
            />
            <p>
              The day, time, place and repeat are picked out for you. “Gym every mon & thu 7am”
              fills in both days, every week, and “bins every monday” on a list comes back when it’s
              due.
            </p>
          </div>
        </section>

        <section class="lp-wrap lp-sec lp-two">
          <div>
            <h2 class="lp-h2">Ask, don’t assume</h2>
            <p>
              Propose a plan and it stays tentative until your partner says yes. They answer with
              one tap, suggest another time, or send a note.
            </p>
            <div class="ld-ask" aria-hidden="true">
              <p class="ld-from">Alex asked</p>
              <p class="ld-asktitle">Dinner at my parents’</p>
              <p>Sunday, 6 PM</p>
              <p class="ld-bubble">Mom is making the lasagna. Can we do it?</p>
              <p class="ld-btns">
                <span class="yes">Yes, add it</span>
                <span>Reply</span>
                <span>Can’t make it</span>
              </p>
            </div>
          </div>
          <div>
            <h2 class="lp-h2">Lists you both keep, and some you don’t</h2>
            <p>
              Groceries, chores, packing, date ideas. Chores can take turns, so the bins aren’t
              always one person’s job. Gift ideas stay private, so surprises stay surprises.
            </p>
            <ListPreview />
          </div>
        </section>

        <section class="lp-wrap lp-sec" aria-labelledby="lp-features">
          <h2 id="lp-features" class="lp-h2">
            Everything a couple plans, together
          </h2>
          <dl class="lp-more">
            <div>
              <dt>A ten-minute weekly check-in</dt>
              <dd>Look at the week, share out what needs doing, and plan time together.</dd>
            </div>
            <div>
              <dt>Ideas for the two of you</dt>
              <dd>Heart the ones you both want, and let Ours pick one for date night.</dd>
            </div>
            <div>
              <dt>Your other calendars</dt>
              <dd>
                Add your work calendar by link. Your partner sees the details, or only “busy”.
              </dd>
            </div>
            <div>
              <dt>Countdowns and reminders</dt>
              <dd>Count down to trips and anniversaries, and get reminded when you choose.</dd>
            </div>
            <div>
              <dt>Waiting on you</dt>
              <dd>
                Everything that needs your answer, and what your partner changed, in one place.
              </dd>
            </div>
            <div>
              <dt>On all your screens</dt>
              <dd>It installs like an app on phones and computers, and works offline.</dd>
            </div>
          </dl>
        </section>

        <section class="lp-wrap lp-sec" aria-labelledby="lp-priv">
          <div class="lp-split">
            <h2 id="lp-priv" class="lp-h2">
              Your plans are yours. Not even we can read them.
            </h2>
            <p>
              Plan titles, times, places, notes, lists, check-ins and your names are encrypted with
              keys that never leave your devices. The server keeps them for you without being able
              to open them.
            </p>
          </div>
          <SealedPreview />
          <p class="lp-loss">
            The price of that: if you lose every device, your recovery phrase and any passkey that
            unlocks your keys, your data is gone for good. Not even we can get it back.
          </p>
          <details class="lp-details">
            <summary>What the server can see, and what to do if you lose a phone</summary>
            <div class="lp-facts">
              <section>
                <h3>What the server can see</h3>
                <ul>
                  <li>Your email address, and which passkey app you use, if you add a passkey</li>
                  <li>
                    How many records you have, roughly how large, when they change and which of you
                    changed them
                  </li>
                  <li>When reminders fire and when notifications are sent</li>
                  <li>Busy times, only if you turn on the calendar feed</li>
                  <li>
                    Outside calendars you subscribe to by link, while it fetches them for you (never
                    stored)
                  </li>
                </ul>
              </section>
              <section>
                <h3>If you lose a phone</h3>
                <p>
                  Lose a phone and you can sign it out and change your keys from another device. A
                  new phone gets your keys from one of your devices, your 12-word recovery phrase,
                  or a passkey you’ve set up to unlock them.
                </p>
              </section>
            </div>
          </details>
        </section>

        <section class="lp-wrap lp-end" aria-labelledby="lp-end">
          <div>
            <h2 id="lp-end" class="lp-h2">
              Look around first
            </h2>
            <p>The demo runs in your browser, with no account. See the week from both sides.</p>
          </div>
          <Cta />
        </section>
      </main>
      <footer class="lp-wrap lp-foot">
        <p>
          {HAS_API ? 'Early build.' : 'Early build: accounts and sync are not live here yet.'} Free
          and open source.
        </p>
        <p>
          <a href="legal/privacy/">Privacy</a> · <a href="legal/terms/">Terms</a> ·{' '}
          <a href="legal/accessibility/">Accessibility</a> ·{' '}
          <a href="https://github.com/jackhale98/ours">Source code</a>
        </p>
      </footer>
    </>
  );
}
