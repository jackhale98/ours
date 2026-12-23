// SPDX-License-Identifier: AGPL-3.0-or-later
import { render } from 'preact';
import '../styles/app.css';
import { ApiError } from '../account/api';
import {
  ALREADY_SIGNED_IN,
  account,
  JoinInsteadError,
  joinInsteadOffer,
  keyLinkOffer,
  openJoinOffer,
  openKeyLink,
  pendingInvite,
  restore,
  setPendingInvite,
  setup,
  takeSignInLink,
} from '../account/session';
import { App, startRequested } from './App';
import { demoRequested } from './demo';
import { store } from './model';
import { seedDemo } from './seed';
import { agenda } from './select';
import { toast } from './ui';

/** Gives the browser a chance to handle input between chunks of start-up work. */
const yieldToBrowser = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Whether the last input was a touch or click, or keys: the milestone strip
 * is focusable so keys can scroll it, and a tap (or closing a plan opened
 * from it) gives it focus too, which shouldn't draw the keyboard outline.
 */
function trackInput(): void {
  const html = document.documentElement;
  const set = (v: string) => () => {
    if (html.dataset.input !== v) html.dataset.input = v;
  };
  addEventListener('pointerdown', set('pointer'), { capture: true, passive: true });
  addEventListener('keydown', set('keys'), { capture: true });
}

/**
 * A key update or device link opened on a device that is already set up. Its
 * keys are checked first; a link that changes the shared key then waits for
 * the new safety code to be compared (review 0005, M4 and N5). Offline, it
 * waits for the connection.
 */
async function openPendingLink(): Promise<void> {
  const link = pendingInvite();
  if (!link || account.value.status !== 'ready') return;
  const failed = (err: unknown, other: string) => {
    if (err instanceof ApiError && err.status === 0) {
      toast('You seem to be offline. Your link opens when you’re back.');
      window.addEventListener('online', () => void openPendingLink(), { once: true });
      return;
    }
    setPendingInvite(null);
    toast(err instanceof Error ? err.message : other);
  };
  try {
    const offer = await openKeyLink(link);
    if (offer.code) keyLinkOffer.value = offer;
    else {
      await offer.apply();
      toast('This device has the new keys.');
    }
  } catch (err) {
    if (!(err instanceof JoinInsteadError)) {
      failed(err, 'That link couldn’t be used.');
      return;
    }
    try {
      const offer = await openJoinOffer(link);
      setPendingInvite(null);
      joinInsteadOffer.value = offer;
    } catch (e) {
      failed(e, 'That invite couldn’t be opened.');
    }
  }
}

export async function mountApp(root: HTMLElement): Promise<void> {
  trackInput();
  // Restore a signed-in account first, so demo data can never be written into
  // it. A slow network doesn't hold up the page: it says it's loading.
  await Promise.race([restore(), new Promise((r) => setTimeout(r, 1500))]);
  // A magic link lands here as #signin=<token>: kept until a tap signs in.
  const signin = takeSignInLink();
  if (signin === 'kept') startRequested.value = true;
  else if (signin === 'signed-in') toast(ALREADY_SIGNED_IN);
  // Setup that was interrupted carries on where it was.
  if (setup.value && location.hash !== '#start') {
    history.replaceState(null, '', `${location.pathname}${location.search}#start`);
    startRequested.value = true;
  }
  if (account.value.status === 'loading') {
    const stop = account.subscribe((a) => {
      if (a.status === 'loading') return;
      setTimeout(() => stop());
      void openPendingLink();
    });
  } else if (pendingInvite() && account.value.status === 'ready') {
    if (!setup.value) {
      history.replaceState(null, '', `${location.pathname}${location.search}#plan`);
      startRequested.value = false;
    }
    void openPendingLink();
  }

  const state = account.value;
  // The demo: for anyone not signed in, and for a device signed in but not set
  // up that asked for it ("Try the demo").
  const demo =
    state.status === 'none' ||
    (demoRequested.value && (state.status === 'needs-keys' || state.status === 'needs-profile'));
  if (demo && store.value.entries.length === 0 && !startRequested.value) {
    // Seed before the first render so the page appears once, complete, but in
    // its own task so start-up never blocks input for long.
    await yieldToBrowser();
    seedDemo();
  }
  await yieldToBrowser();
  agenda(7); // warm the memoised agenda in its own task
  await yieldToBrowser();
  render(<App />, root);
}
