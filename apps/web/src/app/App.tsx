// SPDX-License-Identifier: AGPL-3.0-or-later
/** App shell: rail (desktop), tab bar + FAB (mobile), hash routing, sheets, toasts. */
import { signal } from '@preact/signals';
import { Component, type ComponentChildren } from 'preact';
import { lazy, Suspense } from 'preact/compat';
import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import { kvGet, kvSet } from '../account/db';
import {
  disablePush,
  enablePush,
  pushRunning,
  pushState,
  pushWanted,
  remindersPending,
} from '../account/notify';
import { refusedText } from '../account/outbox';
import {
  ALREADY_SIGNED_IN,
  account,
  backupMissing,
  caughtUp,
  declineJoinOffer,
  joinInsteadOffer,
  joinWithThisAccount,
  keyLinkOffer,
  newKeysFrom,
  phraseKept,
  phraseStale,
  retryRefused,
  retryRotation,
  retrySave,
  rotation,
  rotationLeft,
  saveSetup,
  setPendingInvite,
  setup,
  syncNow,
  takeSignInLink,
} from '../account/session';
import {
  heldForUpdate,
  needsNewKeys,
  refused,
  saveFailed,
  syncStatus,
  unsent,
} from '../account/sync';
import { LogoMark } from '../Logo';
import './appearance';
import { updateReady } from '../update';
import { demoRequested, requestDemo } from './demo';
import { waiting } from './inbox';
import { itemSheet } from './itemopen';
import { activeLists, allLists, currentList } from './lists';
import { findEntry, mode, nameOf, names, partner, store, viewer } from './model';
import { drawerOpen, focusDate, type PlanMode, planHash, planMode, setPlanMode } from './planview';
import { seedDemo } from './seed';
import { now } from './select';
import { isSettingsSection, settingsSection } from './settingsnav';
import { accept, afterAdd, openEvent, openPlanForm, openQuick, SheetHost, sheet } from './sheets';
import { Avatar, CloseButton, Icon, type IconName, Sheet, ToastHost, toast } from './ui';
import { UpdateBanner } from './version';
import { stepPeriod } from './views/Calendar';
import { PlanView } from './views/Plan';

const ListsView = lazy(() => import('./views/Lists').then((m) => ({ default: m.ListsView })));
const CheckinView = lazy(() => import('./views/Checkin').then((m) => ({ default: m.CheckinView })));
const SearchView = lazy(() => import('./views/Search').then((m) => ({ default: m.SearchView })));
const InboxView = lazy(() => import('./views/Inbox').then((m) => ({ default: m.InboxView })));
const PrivacyView = lazy(() => import('./views/Privacy').then((m) => ({ default: m.PrivacyView })));
// A list item's sheet loads when one is opened (itemopen.ts).
const ItemSheetHost = lazy(() => import('./itemsheet').then((m) => ({ default: m.ItemSheetHost })));
const StartView = lazy(() => import('./views/Start').then((m) => ({ default: m.StartView })));

/** Show onboarding (sign-in, setup) instead of the tabs. */
export const startRequested = signal(location.hash === '#start');

export type Tab = 'plan' | 'lists' | 'checkin' | 'settings' | 'inbox' | 'search';
const TABS: [Tab, string, IconName][] = [
  ['plan', 'Plan', 'cal'],
  ['lists', 'Lists', 'list'],
  ['checkin', 'Check-in', 'rings'],
  ['settings', 'Settings', 'settings'],
];
export const isTab = (h: string): h is Tab =>
  h === 'inbox' || h === 'search' || TABS.some(([t]) => t === h);

export const tab = signal<Tab>('plan');
/** The keyboard shortcuts sheet ("?"). */
const helpOpen = signal(false);

const SHORTCUTS: [string, string][] = [
  ['N', 'New plan (on Lists: add to the list)'],
  ['/', 'Search'],
  ['T', 'Today'],
  ['D, W, M', 'Agenda, week, month (or 1, 2, 3)'],
  ['J, K', 'Next or previous week or month'],
  ['E', 'Edit the plan that’s open'],
  ['↑ ↓', 'Move between items in a list'],
  ['Alt + ↑ ↓', 'Move an item up or down'],
  ['X', 'Tick the item'],
  ['Esc', 'Close'],
  ['?', 'These shortcuts'],
];

function ShortcutsSheet() {
  if (!helpOpen.value) return null;
  const close = () => {
    helpOpen.value = false;
  };
  return (
    <Sheet labelledBy="kb-title" onClose={close}>
      <div class="sh-head">
        <h2 id="kb-title">Keyboard shortcuts</h2>
        <CloseButton onClose={close} />
      </div>
      <dl class="kbd-list">
        {SHORTCUTS.map(([k, what]) => (
          <div key={k}>
            <dt>
              <kbd>{k}</kbd>
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </Sheet>
  );
}

/** The open list's add box, if one is on screen (Lists). */
const addBox = () => document.querySelector<HTMLInputElement>('.listcard .additem input.txt');
/** The open list's name, for the floating button's label. */
const addBoxName = (): string | null => {
  const all = allLists();
  const cur = all.find((l) => l.id === currentList.value) ?? activeLists()[0];
  return cur?.rec.data.name ?? null;
};
/** Puts the cursor in the open list's add box. False when there's none. */
function focusAddBox(): boolean {
  const box = addBox();
  if (!box) return false;
  box.scrollIntoView({ block: 'nearest' });
  box.focus();
  return true;
}
/**
 * Links from notifications: #plan&open=<id>. A "Yes" tapped on the
 * notification arrives separately (the service worker records it on this
 * device), so a link on its own can only open a plan, never accept it.
 */
async function deepLink(id: string): Promise<void> {
  history.replaceState(null, '', '#plan');
  tab.value = 'plan';
  startRequested.value = false;
  if (setup.peek()) void saveSetup(null);
  if (!findEntry(id)) await syncNow()?.catch(() => undefined);
  const e = findEntry(id);
  if (e?.rec.kind === 'item') {
    // A chore's reminder: open the chore, over its lists.
    history.replaceState(null, '', '#lists');
    tab.value = 'lists';
    itemSheet.value = id;
    return;
  }
  if (e?.rec.kind !== 'event') {
    toast(
      mode.peek() === 'account' && !caughtUp()
        ? 'That isn’t on this device yet. It will show here once it syncs.'
        : 'That was removed.',
    );
    return;
  }
  const d = e.rec.data;
  const pending = await kvGet<{ id: string; at: number }>('pending-accept').catch(() => undefined);
  if (pending) await kvSet('pending-accept', null).catch(() => undefined);
  const yes = pending?.id === id && Date.now() - pending.at < 10 * 60_000;
  if (yes && d.status === 'proposed' && d.proposed_by === partner.value) accept(id);
  else openEvent(id);
}

function syncFromHash() {
  const h = location.hash.slice(1);
  const link = /^plan&open=([A-Za-z0-9-]{1,64})$/.exec(h);
  if (link?.[1]) {
    void deepLink(link[1]);
    return;
  }
  if (h === 'start') {
    startRequested.value = true;
    requestDemo(false);
    return;
  }
  // Going anywhere else leaves setup; the banner still asks for the phrase.
  if (setup.peek() && (h === 'privacy' || h === 'demo' || isTab(h) || /^(plan|settings)\//.test(h)))
    void saveSetup(null);
  if (h === 'demo') {
    // "Try the demo": this week, even on a device signed in but not set up.
    requestDemo(true);
    const st = account.value.status;
    const unset = st === 'none' || st === 'needs-keys' || st === 'needs-profile';
    if (unset && store.value.entries.length === 0) seedDemo();
    history.replaceState(null, '', '#plan');
    setPlanMode('agenda', false);
    tab.value = 'plan';
    startRequested.value = false;
    return;
  }
  const view = /^plan\/(week|month)$/.exec(h);
  if (view?.[1]) {
    setPlanMode(view[1] as PlanMode, false);
    tab.value = 'plan';
    startRequested.value = false;
    return;
  }
  if (h === 'plan') setPlanMode('agenda', false);
  // A part of Settings (#settings/reminders); the tab was called Privacy,
  // and its old address still opens it.
  const part = /^settings\/([a-z]+)$/.exec(h)?.[1];
  if (h === 'privacy' || (part && isSettingsSection(part))) {
    settingsSection.value = part && isSettingsSection(part) ? part : 'privacy';
    tab.value = 'settings';
    startRequested.value = false;
    return;
  }
  if (isTab(h)) {
    tab.value = h;
    startRequested.value = false;
  }
}

export function go(t: Tab) {
  sheet.value = null;
  // The Plan tab reopens in the view last used on this device.
  const hash = t === 'plan' ? planHash() : t;
  if (location.hash !== `#${hash}`) location.hash = hash;
  tab.value = t;
  startRequested.value = false;
  if (setup.peek()) void saveSetup(null);
  window.scrollTo(0, 0);
  document.getElementById('main')?.focus({ preventScroll: true });
}

function Nav({ variant }: { variant: 'rail' | 'tabbar' }) {
  return (
    <>
      {TABS.map(([t, label, icon]) => (
        <a
          key={t}
          href={`#${t}`}
          class={variant === 'rail' ? 'navbtn' : 'tabbtn'}
          aria-current={tab.value === t ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault();
            go(t);
          }}
        >
          <Icon name={icon} size={20} />
          {label}
        </a>
      ))}
    </>
  );
}

/** Search: a rail entry (with its shortcut) on desktop, a header button on phones. */
function SearchLink({ variant }: { variant: 'rail' | 'top' }) {
  const target: Tab = 'search';
  return (
    <a
      href={`#${target}`}
      class={variant === 'rail' ? 'navbtn' : 'iconbtn wo-top'}
      aria-current={tab.value === 'search' ? 'page' : undefined}
      aria-label={variant === 'top' ? 'Search' : undefined}
      aria-keyshortcuts="/"
      onClick={(e) => {
        e.preventDefault();
        go(target);
      }}
    >
      <Icon name="search" size={20} />
      {variant === 'rail' && (
        <>
          Search
          <kbd>/</kbd>
        </>
      )}
    </a>
  );
}

/** "Waiting on you", with how many: a rail entry on desktop, a header button on phones. */
function WaitingLink({ variant }: { variant: 'rail' | 'top' }) {
  const n = waiting.value.length;
  const label = n ? `Waiting on you: ${n}` : 'Waiting on you: nothing';
  const target: Tab = 'inbox';
  return (
    <a
      href={`#${target}`}
      class={variant === 'rail' ? 'navbtn wo-link' : 'iconbtn wo-top'}
      aria-current={tab.value === 'inbox' ? 'page' : undefined}
      aria-label={variant === 'top' ? label : undefined}
      onClick={(e) => {
        e.preventDefault();
        go(target);
      }}
    >
      <Icon name="inbox" size={20} />
      {variant === 'rail' && 'Waiting on you'}
      {n > 0 && (
        <span class="badge" aria-hidden={variant === 'top' ? 'true' : undefined}>
          {n}
        </span>
      )}
    </a>
  );
}

/** The demo, opened on a device that's signed in but not set up yet. */
function DemoWhileSettingUp() {
  const acct = account.value.status;
  if (!demoRequested.value || (acct !== 'needs-keys' && acct !== 'needs-profile')) return null;
  return (
    <div class="keybanner" role="status">
      <Icon name="lock" size={16} />
      <span>
        This is the demo. You’re signed in, but{' '}
        {acct === 'needs-keys'
          ? 'this device doesn’t have your keys yet.'
          : 'your space isn’t set up yet.'}{' '}
        <a href="#start">Finish signing in</a>
      </span>
    </div>
  );
}

/** A change that isn't stored yet: only this window has it. */
function SaveFailedBanner() {
  if (!saveFailed.value) return null;
  return (
    <div class="keybanner problem" role="alert">
      <Icon name="download" size={16} />
      <span>
        Your last change isn’t saved: this device wouldn’t store it. Its storage may be full. Keep
        Ours open until this message goes.{' '}
        <button type="button" class="linkbtn" onClick={() => void retrySave()}>
          Try again
        </button>
      </span>
    </div>
  );
}

/** Reminders this person counts on won't show on this device: say so, and offer the fix. */
function NotificationsBanner() {
  const [busy, setBusy] = useState(false);
  if (mode.value === 'demo' || !pushWanted.value) return null;
  const state = pushState.value;
  const run = async (fn: () => Promise<void>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast(ok);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'That didn’t work. Try again.');
    } finally {
      setBusy(false);
    }
  };
  if (state === 'on' && !pushRunning.value)
    return (
      <div class="keybanner problem" role="status">
        <Icon name="bell" size={16} />
        <span>
          Reminders aren’t going out at the moment. It’s a problem with the server, not your phone.
          Keep an eye on your plans here until this message goes.
        </span>
      </div>
    );
  if (state !== 'lost' && state !== 'denied') return null;
  return (
    <div class="keybanner problem" role="status">
      <Icon name="bell" size={16} />
      <span>
        {state === 'lost'
          ? 'Notifications stopped on this device, so reminders won’t show here. '
          : 'Notifications for Ours are blocked on this device, so reminders won’t show here. Allow them in its settings. '}
        {state === 'lost' && (
          <>
            <button
              type="button"
              class="linkbtn"
              disabled={busy}
              onClick={() => void run(enablePush, 'Notifications on.')}
            >
              Turn back on
            </button>{' '}
            or{' '}
          </>
        )}
        <button
          type="button"
          class="linkbtn"
          disabled={busy}
          onClick={() => void run(disablePush, 'Notifications off on this device.')}
        >
          {state === 'lost' ? 'leave them off' : 'Leave them off'}
        </button>
      </span>
    </div>
  );
}

/** Changes the server wouldn't take: what they are, why, and what to do. */
function RefusedBanner() {
  const [busy, setBusy] = useState(false);
  const list = refused.value;
  if (!list.length) return null;
  return (
    <div class="keybanner problem" role="status">
      <Icon name="lock" size={16} />
      <div>
        {refusedText(list, nameOf(partner.value)).map((text) => (
          <p key={text}>{text}</p>
        ))}
        {list.some((r) => r.reason !== 'too_large') && (
          <button
            type="button"
            class="linkbtn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await retryRefused()?.catch(() => {});
              setBusy(false);
              if (!refused.value.length) toast('Saved to your space.');
              else if (syncStatus.value === 'offline') toast('You seem to be offline.');
              else toast('Still not accepted.');
            }}
          >
            {busy ? 'Trying…' : 'Try again'}
          </button>
        )}
      </div>
    </div>
  );
}

/** Records from a newer version of the app are waiting: updating reads them. */
function HeldBanner() {
  if (!heldForUpdate.value || needsNewKeys.value || updateReady.value) return null;
  return (
    <div class="keybanner update" role="status">
      <Icon name="download" size={16} />
      <span>
        Some changes were made in a newer version of Ours, so they can’t show here yet.{' '}
        <button type="button" class="linkbtn" onClick={() => location.reload()}>
          Update now
        </button>
      </span>
    </div>
  );
}

/** Shown while this device lacks keys that were rotated elsewhere (ADR 0013). */
function NewKeysBanner() {
  if (!needsNewKeys.value || keyLinkOffer.value) return null;
  const from = newKeysFrom();
  return (
    <div class="keybanner" role="status">
      <Icon name="lock" size={16} />
      <span>
        {from === 'my-device'
          ? 'Your keys were changed on another of your devices. On that device, go to Settings → Link a new device, and open the link here.'
          : `${nameOf(partner.value)} changed your shared keys. Open the key update link they sent you, or a device link from your other device that already has the new keys. Until then, new plans can’t sync.`}
      </span>
    </div>
  );
}

/**
 * A key update link, opened and checked, waiting for the two of you to
 * compare the new safety code before it's used (review 0005, M4).
 */
function KeyLinkPrompt() {
  const offer = keyLinkOffer.value;
  if (!offer) return null;
  const who = nameOf(partner.value);
  const mine = offer.kind === 'device';
  return (
    <section class="keybanner keylink" aria-labelledby="kl-h">
      <Icon name="lock" size={16} />
      <div>
        <h2 class="h3" id="kl-h">
          {mine ? 'New keys from your other device' : `New keys from ${who}`}
        </h2>
        <p>
          {mine
            ? `Before using them, compare this safety code with the one in Settings on your other device, or on ${who}’s phone:`
            : `Before using them, compare this safety code with the one on ${who}’s phone, in person or on a call:`}
        </p>
        <p class="fp">
          <span class="code">{offer.code}</span>
        </p>
        <p class="small">
          If the numbers differ, don’t use these keys: someone else made the link.
        </p>
        <div class="btnrow">
          <button
            type="button"
            class="btn sm primary"
            onClick={async () => {
              try {
                await offer.apply();
                keyLinkOffer.value = null;
                toast(
                  offer.kind === 'rekey'
                    ? 'New keys added. Make a new recovery phrase in Settings.'
                    : 'This device has the new keys.',
                );
              } catch (err) {
                toast(err instanceof Error ? err.message : 'That link couldn’t be used.');
              }
            }}
          >
            They match, use these keys
          </button>
          <button
            type="button"
            class="btn sm ghost"
            onClick={() => {
              keyLinkOffer.value = null;
              setPendingInvite(null);
              toast('Not used. Tell them, and compare codes again once they’ve made a new link.');
            }}
          >
            They don’t match
          </button>
        </div>
      </div>
    </section>
  );
}

/**
 * A partner's invite, opened by someone who already made a space of their own
 * with nobody else in it: usually because the invite got lost on the way
 * through email sign-in. Offers to start over and join instead.
 */
function JoinInsteadPrompt() {
  const offer = joinInsteadOffer.value;
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!offer) return null;
  const { made } = offer;
  const who = offer.inviter ?? 'your partner';
  const join = async () => {
    setBusy(true);
    try {
      await joinWithThisAccount(offer);
      startRequested.value = true;
      location.hash = 'start';
      toast(`You’ve joined ${who}. Save your new phrase.`);
    } catch (err) {
      setArmed(false);
      toast(err instanceof Error ? err.message : 'That didn’t work. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="keybanner keylink" aria-labelledby="ji-h">
      <Icon name="lock" size={16} />
      <div>
        <h2 class="h3" id="ji-h">
          Join {offer.inviter ? `${offer.inviter}’s` : 'your partner’s'} space?
        </h2>
        <p>
          This is an invite from {who}. You can join with this account: your sign-in, passkeys and
          devices stay, and your own space is removed. Next you’ll save a new recovery phrase and
          compare a safety code with {who}; your other devices will need a device link.
        </p>
        {made > 0 && (
          <p class="small">
            Your space has {made} {made === 1 ? 'thing' : 'things'} in it
            {offer.unreadable > 0 ? ` (${offer.unreadable} this device can’t open)` : ''}, which
            will be deleted.
          </p>
        )}
        <div class="btnrow">
          <button
            type="button"
            class="btn sm primary"
            disabled={busy}
            onClick={() => {
              if (!armed) {
                setArmed(true);
                return;
              }
              void join();
            }}
          >
            {!armed
              ? made === 0
                ? 'Join with this account'
                : 'Delete them and join'
              : made === 0
                ? `Tap again to join ${who}`
                : `Tap again: delete ${made} and join`}
          </button>
          <button
            type="button"
            class="btn sm ghost"
            onClick={() => {
              void declineJoinOffer(offer);
              toast('Not used. Open the link again if you change your mind.');
            }}
          >
            Keep my space
          </button>
        </div>
      </div>
    </section>
  );
}

/** A rotation that's waiting on the server, or still re-encrypting (review 0005, H2 and M2). */
function RotationBanner() {
  const r = rotation.value;
  if (!r) return null;
  if (r.stage === 'staged') {
    if (!r.backup) return null;
    return (
      <div class="keybanner" role="status">
        <Icon name="lock" size={16} />
        <span>
          Your new keys aren’t in use yet: the server didn’t confirm.{' '}
          <button
            type="button"
            class="linkbtn"
            onClick={() =>
              void retryRotation().then(
                () => toast('Done. Your space has new keys.'),
                (err) =>
                  toast(err instanceof Error ? err.message : 'Still couldn’t. Try again later.'),
              )
            }
          >
            Try again
          </button>
        </span>
      </div>
    );
  }
  const left = rotationLeft.value;
  return (
    <div class="keybanner" role="status">
      <Icon name="lock" size={16} />
      <span>
        Re-encrypting under the new keys
        {left ? `: ${left.space + left.mine} left` : ''}. Keep Ours open and online for a moment.
      </span>
    </div>
  );
}

/** After taking new keys from a link, the old recovery phrase can't restore them (review 0005, M3). */
function PhraseBanner() {
  if (phraseKept.value)
    return (
      <div class="keybanner" role="status">
        <Icon name="lock" size={16} />
        <span>
          The keys didn’t change, but your new recovery phrase was saved: keep it, it’s now the one
          that restores your keys. <a href="#settings/privacy">Details in Settings</a>.
        </span>
      </div>
    );
  if (backupMissing.value)
    return (
      <div class="keybanner" role="status">
        <Icon name="lock" size={16} />
        <span>
          You haven’t saved a recovery phrase. If you lose this device, nobody can get your private
          plans back.{' '}
          <button
            type="button"
            class="linkbtn"
            onClick={() => {
              void saveSetup({ step: 'recovery', joined: false, only: true });
              startRequested.value = true;
              location.hash = 'start';
            }}
          >
            Save it now
          </button>
        </span>
      </div>
    );
  if (!phraseStale.value || needsNewKeys.value) return null;
  return (
    <div class="keybanner" role="status">
      <Icon name="lock" size={16} />
      <span>
        Your keys changed, so your recovery phrase can’t restore them.{' '}
        <a href="#settings/privacy">Make a new phrase in Settings</a>.
      </span>
    </div>
  );
}

/** A part of the app whose files didn't arrive (offline, or a new version replaced them). */
class LoadGuard extends Component<{ children: ComponentChildren }, { failed: boolean }> {
  override state = { failed: false };
  static override getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(err: unknown) {
    reportError(err);
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section class="card">
        <h2 class="h3">This part of Ours didn’t load</h2>
        <p class="d">
          You may be offline, or a new version has replaced it. Your plans and lists are safe.
        </p>
        <button type="button" class="btn primary" onClick={() => location.reload()}>
          Load it again
        </button>
      </section>
    );
  }
}

const TITLES: Record<Tab, string> = {
  plan: 'Plan',
  lists: 'Lists',
  checkin: 'Check-in',
  settings: 'Settings',
  inbox: 'Waiting on you',
  search: 'Search',
};

export function App() {
  // Before the first paint: a shortcut pressed as soon as the page shows works.
  useLayoutEffect(() => {
    syncFromHash();
    afterAdd.value = () => go('plan');
    const onHash = () => {
      if (location.hash.startsWith('#signin=')) {
        // A magic link opened in this already-running tab: kept until a tap.
        const signin = takeSignInLink();
        if (signin === 'kept') startRequested.value = true;
        else if (signin === 'signed-in') toast(ALREADY_SIGNED_IN);
        return;
      }
      syncFromHash();
    };
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (t.closest('input, textarea, select, [contenteditable]')) return;
      // In a plan's sheet, "e" edits it (review 0009, P-14).
      const open = sheet.value;
      if (open?.type === 'event' && e.key === 'e') {
        e.preventDefault();
        openPlanForm(open.id);
        return;
      }
      if (open || helpOpen.value) return;
      if (e.key === '?') {
        e.preventDefault();
        helpOpen.value = true;
        return;
      }
      // Inside a list its own keys apply (x, e, arrows).
      if (t.closest('.listcard')) return;
      // Views and periods, as in other calendars: T, D/W/M (or 1/2/3), J/K.
      const views: Record<string, PlanMode> = {
        d: 'agenda',
        w: 'week',
        m: 'month',
        '1': 'agenda',
        '2': 'week',
        '3': 'month',
      };
      if (e.key === 't') {
        e.preventDefault();
        focusDate.value = null;
        if (tab.value !== 'plan') go('plan');
        return;
      }
      const mode = views[e.key];
      if (mode) {
        e.preventDefault();
        if (tab.value !== 'plan') go('plan');
        setPlanMode(mode);
        return;
      }
      if ((e.key === 'j' || e.key === 'k') && tab.value === 'plan' && planMode.value !== 'agenda') {
        e.preventDefault();
        stepPeriod(e.key === 'j' ? 1 : -1);
        return;
      }
      // On Lists, "n" or "a" adds to the list on screen; Shift+N is still a new plan (L-16).
      if (tab.value === 'lists' && (e.key === 'n' || e.key === 'a') && focusAddBox()) {
        e.preventDefault();
        return;
      }
      if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        openQuick();
      }
      if (e.key === '/') {
        e.preventDefault();
        go('search');
      }
    };
    // Keep "today" correct across midnight and long-lived tabs.
    const tick = setInterval(() => {
      now.value = Date.now();
    }, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') now.value = Date.now();
    };
    // The service worker says a notification arrived, or asks to open a plan.
    const onWorker = (e: MessageEvent) => {
      const data = e.data as { type?: string; hash?: string } | null;
      if (data?.type === 'ours-sync') void syncNow();
      if (data?.type === 'ours-open' && typeof data.hash === 'string') location.hash = data.hash;
    };
    navigator.serviceWorker?.addEventListener('message', onWorker);
    window.addEventListener('hashchange', onHash);
    document.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      navigator.serviceWorker?.removeEventListener('message', onWorker);
      window.removeEventListener('hashchange', onHash);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(tick);
    };
  }, []);

  const me = viewer.value;
  const p = partner.value;
  const n = names.value;
  const acct = account.value.status;
  // Signed in but not set up yet (no space, or no keys on this device): onboarding only.
  const settingUp = acct === 'needs-profile' || acct === 'needs-keys';
  const onboarding =
    startRequested.value ||
    !!setup.value ||
    acct === 'loading' ||
    (settingUp && !demoRequested.value);
  const View = {
    plan: PlanView,
    lists: ListsView,
    checkin: CheckinView,
    settings: PrivacyView,
    inbox: InboxView,
    search: SearchView,
  }[tab.value];
  // Render the element directly (not a new component each render) so the
  // onboarding state, like a generated recovery phrase, survives re-renders.
  const content = onboarding ? (
    <StartView
      onFinished={() => {
        startRequested.value = false;
        void saveSetup(null);
        go('plan');
      }}
    />
  ) : (
    <View />
  );
  const inSetup = !!setup.value;
  useEffect(() => {
    // Setup has its own address, so the tabs lead out of it.
    if (!inSetup) return;
    startRequested.value = true;
    if (location.hash !== '#start') history.replaceState(null, '', '#start');
  }, [inSetup]);
  useEffect(() => {
    // Turned out not to be signed in, after the page was already up: the demo.
    if (acct === 'none' && !startRequested.peek() && store.peek().entries.length === 0) seedDemo();
  }, [acct]);
  const demo = mode.value === 'demo' && (acct === 'none' || demoRequested.value);
  const title = onboarding ? 'Set up' : TITLES[tab.value];
  useEffect(() => {
    document.title = `${title} · Ours${demo && !onboarding ? ' demo' : ''}`;
  }, [title, demo, onboarding]);
  const status = syncStatus.value;
  // Nothing to say about syncing until this device is set up.
  const quiet = mode.value === 'demo' && !demo;
  const statusText = quiet
    ? ''
    : demo
      ? 'Demo'
      : saveFailed.value
        ? 'Not saved'
        : status === 'synced' && refused.value.length
          ? 'Not all synced'
          : status === 'synced' && !remindersPending.value && !unsent.value
            ? 'Synced'
            : status === 'synced' || status === 'syncing'
              ? 'Syncing'
              : status === 'offline'
                ? 'Offline'
                : 'Sync problem';

  return (
    <>
      {/* biome-ignore lint/a11y/useValidAnchor: a skip link to #main; the click only keeps the address, which names the open view */}
      <a
        class="skip-link"
        href="#main"
        onClick={(e) => {
          // The address says which view is open, so it stays as it is.
          e.preventDefault();
          const main = document.getElementById('main');
          main?.focus({ preventScroll: true });
          main?.scrollIntoView({ block: 'start' });
        }}
      >
        Skip to content
      </a>
      <div class="shell">
        <nav class="rail" aria-label="Main">
          <a class="logo" href="./" aria-label="Ours home">
            <LogoMark size={30} />
            ours
          </a>
          <Nav variant="rail" />
          <WaitingLink variant="rail" />
          <SearchLink variant="rail" />
          <button type="button" class="btn primary newbtn" onClick={() => openQuick()}>
            <span class="row">
              <Icon name="plus" />
              New plan
            </span>
            <kbd>N</kbd>
          </button>
          <div class="couple">
            <span class="pair">
              <Avatar slot={me} />
              <Avatar slot={p} />
            </span>
            {!quiet && (
              <span>
                <b>
                  {n[me]} &amp; {n[p]}
                </b>
                <br />
                {demo ? `Viewing as ${n[me]}` : `Signed in as ${n[me]}`}
              </span>
            )}
            <span class="demo" role={demo ? undefined : 'status'} hidden={quiet}>
              {demo ? 'Demo · sample data' : statusText}
            </span>
          </div>
        </nav>
        <main id="main" tabIndex={-1} class={`v-${onboarding ? 'start' : tab.value}`}>
          <div class="mtop">
            <a class="logo" href="./" aria-label="Ours home">
              <LogoMark size={26} />
              ours
            </a>
            <span class="demo" role={demo ? undefined : 'status'} hidden={quiet}>
              {statusText}
            </span>
            <SearchLink variant="top" />
            <WaitingLink variant="top" />
            <span class="pair">
              <Avatar slot={me} />
              <Avatar slot={p} />
            </span>
          </div>
          <SaveFailedBanner />
          <UpdateBanner />
          <KeyLinkPrompt />
          <JoinInsteadPrompt />
          <NewKeysBanner />
          <HeldBanner />
          <RefusedBanner />
          <NotificationsBanner />
          <DemoWhileSettingUp />
          <RotationBanner />
          {!onboarding && <PhraseBanner />}
          <LoadGuard key={onboarding ? 'start' : tab.value}>
            <Suspense fallback={<p class="nothing">Loading…</p>}>{content}</Suspense>
          </LoadGuard>
        </main>
      </div>
      <nav class="tabbar" aria-label="Main">
        <Nav variant="tabbar" />
      </nav>
      {!drawerOpen.value && (
        <button
          type="button"
          class="fab"
          onClick={() => (tab.value === 'lists' && focusAddBox()) || openQuick()}
          aria-label={tab.value === 'lists' && addBoxName() ? `Add to ${addBoxName()}` : 'New plan'}
        >
          <Icon name="plus" size={26} />
        </button>
      )}
      <SheetHost />
      {itemSheet.value && (
        <Suspense fallback={null}>
          <ItemSheetHost />
        </Suspense>
      )}
      <ShortcutsSheet />
      <ToastHost />
    </>
  );
}
