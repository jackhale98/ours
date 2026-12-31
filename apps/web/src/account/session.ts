// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Account state and the onboarding flows: sign-in, creating a space and its
 * keys, the recovery phrase and backup, inviting a partner, joining with an
 * invite, and restoring keys on a new device.
 *
 * Every key is generated and used on this device. The server receives only
 * ciphertext: wrapped invites, the backup sealed with the recovery phrase,
 * and encrypted records.
 */
import {
  createDeviceInvite,
  createPartnerInvite,
  createRekeyInvite,
  formatInviteFragment,
  fromBase64Url,
  generateKey,
  KeyRing,
  keyId,
  openDeviceInvite,
  openPartnerInvite,
  openRekeyInvite,
  openUnlock,
  parseInviteFragment,
  safetyCode,
  sealUnlock,
  toBase64Url,
  UNLOCK_SALT,
} from '@ours/core/crypto';
import { signal } from '@preact/signals';
import type { Slot } from '../app/model';
import { clearStore, settings, store, updateSettings } from '../app/model';
import { HAS_API } from '../config';
import { ApiError, api, setToken, whenSignedOut } from './api';
import {
  dropKept,
  empty,
  erase,
  type Kept,
  kvDelete,
  kvGet,
  kvSet,
  stopStorage,
  withDb,
} from './db';
import { feedOn, newFeedLink, setPartnerPresent, startFeeds, stopFeeds } from './feeds';
import { dropStaged, loadRing, saveRing } from './keystore';
import {
  flushNotices,
  forgetReminders,
  remindersAfterSync,
  startNotifications,
  stopNotifications,
  unsubscribeLocally,
} from './notify';
import { userVerified } from './passkeys';
import {
  activeRing,
  copyRing,
  dropUnconfirmed,
  type Floor,
  KeyLinkError,
  type KeyState,
  type Kid,
  mergeFloor,
  refusal,
  stagedAction,
  stagedOutcome,
  takeKeys,
} from './rotation';
import { needsNewKeys, SyncEngine } from './sync';
import { onTabMessage, tellTabs } from './tabs';

export interface Session {
  token: string;
  user: { id: string; email: string };
  device_id: string;
}

interface MeResponse {
  user: {
    id: string;
    email: string;
    personal_key_version?: number;
    personal_kids?: Kid[];
    /** When this person last changed keys (rotation), if ever. */
    keys_changed_at?: number | null;
  };
  device_id: string;
  /** When this session signed in or last confirmed with a passkey. */
  signed_in_at?: number;
  /** Whether passkeys may be set up to unlock keys (ADR 0015). */
  passkey_unlock?: boolean;
  devices: { id: string; label: string; created_at: number; last_seen: number | null }[];
  spaces: {
    space_id: string;
    role: Slot;
    members: { user_id: string; role: Slot; key_version?: number }[];
    key_version?: number;
    rotated_rev?: number;
    rotated_by?: string | null;
    rotated_at?: number | null;
    kids?: Kid[];
  }[];
  passkeys: number;
}

export type AccountState =
  | { status: 'none' } // no account on this device (demo or landing)
  /** `failed`: signed in, but the account couldn't be loaded, and there's no copy here to show. */
  | { status: 'loading'; failed?: boolean }
  | { status: 'needs-profile'; session: Session } // signed in, no space yet
  | { status: 'needs-keys'; session: Session; spaceId: string; slot: Slot } // space exists, keys not on this device
  | { status: 'ready'; session: Session; spaceId: string; slot: Slot; partnerJoined: boolean };

export const account = signal<AccountState>({ status: HAS_API ? 'loading' : 'none' });
export const me = signal<MeResponse | null>(null);
let engine: SyncEngine | null = null;
/** What the running engine was started with: when the server says otherwise, it starts again. */
let engineFor = '';
let ring: KeyRing | null = null;
/** Set while this window signs out: nothing else starts. */
let leaving = false;

const PENDING_INVITE = 'ours-pending-invite';
const COLORS: Record<Slot, string> = { a: '#2b6e8c', b: '#b3486a' };

/**
 * An opened invite or device link, kept in this tab until it's used. When a
 * sign-in link is asked for, it's also kept on the device for that email
 * address, because the email's link often opens in a new tab or the browser
 * instead of the installed app: kept per tab only, the invite was lost and
 * the partner made a space of their own (ADR 0016). After signing in it's
 * kept only if that's the address signed in with, and only in that tab; it's
 * dropped after a day (invites expire on the server within one) and at sign
 * out, so on a shared browser it doesn't reach someone else (review 0007, M3).
 */
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
interface KeptInvite {
  fragment: string;
  at: number;
  email: string;
}
function keptInvite(): KeptInvite | null {
  try {
    const raw = localStorage.getItem(PENDING_INVITE);
    if (!raw) return null;
    const k = JSON.parse(raw) as Partial<KeptInvite>;
    if (
      typeof k.fragment === 'string' &&
      typeof k.email === 'string' &&
      typeof k.at === 'number' &&
      Date.now() - k.at < PENDING_TTL_MS
    )
      return k as KeptInvite;
    localStorage.removeItem(PENDING_INVITE);
  } catch {
    // Storage blocked.
  }
  return null;
}
/** This tab's invite. One kept for a sign-in link comes back only after signing in with that address. */
export function pendingInvite(): string | null {
  try {
    return sessionStorage.getItem(PENDING_INVITE);
  } catch {
    return null;
  }
}
export function setPendingInvite(fragment: string | null): void {
  try {
    if (fragment) sessionStorage.setItem(PENDING_INVITE, fragment);
    else sessionStorage.removeItem(PENDING_INVITE);
  } catch {
    // ignore
  }
  try {
    if (!fragment) localStorage.removeItem(PENDING_INVITE);
  } catch {
    // ignore
  }
}
/** Keeps this tab's invite on the device for the sign-in link asked for with this address. */
function keepInviteFor(email: string): void {
  const fragment = pendingInvite();
  if (!fragment) return;
  try {
    localStorage.setItem(
      PENDING_INVITE,
      JSON.stringify({ fragment, at: Date.now(), email: email.trim().toLowerCase() }),
    );
  } catch {
    // Private mode: kept in this tab only.
  }
}
/** Signed in: the kept invite stays (in this tab only) if it was kept for this address. */
function claimKeptInvite(email: string): void {
  const kept = keptInvite();
  try {
    localStorage.removeItem(PENDING_INVITE);
  } catch {
    // ignore
  }
  try {
    if (kept && kept.email === email.trim().toLowerCase())
      sessionStorage.setItem(PENDING_INVITE, kept.fragment);
    // Kept for someone else: not this person's, in this tab either (review 0007, C1).
    else if (kept && sessionStorage.getItem(PENDING_INVITE) === kept.fragment)
      sessionStorage.removeItem(PENDING_INVITE);
  } catch {
    // ignore
  }
}
/** This tab's invite's id (not its secret), sent when opening a sign-in link. */
const tabInviteId = () => {
  const f = pendingInvite();
  if (!f) return undefined;
  try {
    return parseInviteFragment(f).inviteId;
  } catch {
    return undefined;
  }
};

/* ---------- start-up ---------- */

/**
 * This device's last session ended without anyone signing out here: it was
 * removed from another device, or unused for too long (the server doesn't say
 * which). The start screen explains it, and what became of unsent changes.
 */
export const endedSession = signal<Kept | null>(null);

export async function restore(): Promise<void> {
  if (!HAS_API) {
    account.value = { status: 'none' };
    return;
  }
  listenToTabs();
  let session: Session | undefined;
  try {
    session = await kvGet<Session>('session');
  } catch {
    // Storage is blocked (some private windows): only the demo works here.
    account.value = { status: 'none' };
    return;
  }
  if (!session) {
    account.value = { status: 'none' };
    endedSession.value = (await kvGet<Kept>('kept').catch(() => undefined)) ?? null;
    // Anything else here was left by a sign-out that didn't finish.
    if (!endedSession.value) await empty({ ifSignedOut: true }).catch(() => {});
    return;
  }
  setToken(session.token);
  // Set up here before: show what's on the device now, and ask the server
  // meanwhile. Not halfway through joining or creating a space: then only
  // the server knows where things stand.
  const settled = !(await kvGet('joining')) && !(await kvGet('starting'));
  const cached = settled ? await kvGet<MeResponse>('me') : undefined;
  if (cached?.spaces[0]) {
    ring = await loadRing();
    if (ring?.spaceKeys(cached.spaces[0].space_id).length) {
      await inTurn(() => settle(session, cached, false));
      void refresh(session).catch(() => {});
      return;
    }
  }
  try {
    await refresh(session);
  } catch {
    account.value = { status: 'loading', failed: true };
    window.addEventListener('online', () => void retryRestore(), { once: true });
  }
}

/** "Try again" when the account couldn't be loaded. */
export async function retryRestore(): Promise<void> {
  if (account.value.status !== 'loading') return;
  account.value = { status: 'loading' };
  await restore();
}

let line: Promise<unknown> = Promise.resolve();
/** One at a time: two of these at once could start two engines. */
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const next = line.then(fn);
  line = next.catch(() => {});
  return next;
}

/** Works out where this account is in setup and starts sync when ready. */
function refresh(session: Session): Promise<void> {
  return inTurn(async () => {
    if (leaving) return;
    let info: MeResponse;
    let fresh = true;
    try {
      info = await api<MeResponse>('/me');
    } catch (err) {
      // Signed out by the server: `endSession` is already on it.
      if (err instanceof ApiError && err.status === 401) return;
      // Offline: carry on from what this device knows.
      fresh = false;
      const cached = await kvGet<MeResponse>('me');
      if (!cached) throw err;
      info = cached;
    }
    if (!leaving) await settle(session, info, fresh);
  });
}

async function settle(session: Session, info: MeResponse, fresh: boolean): Promise<void> {
  // A join with this account (ADR 0016) whose answer this device didn't get:
  // the server says whether it happened (review 0007, H1 and M1).
  const joining = fresh ? await kvGet<Joining>('joining') : undefined;
  let joinedNow: Joining | null = null;
  if (joining) {
    if (info.spaces.some((x) => x.space_id === joining.space)) joinedNow = joining;
    // Not yet: it may still be on its way from another tab of this app.
    else if (Date.now() - (joining.at ?? 0) > 2 * 60_000) {
      // It didn't happen: drop the keys it brought.
      ring = ring ?? (await loadRing());
      if (ring && joining.space !== info.spaces[0]?.space_id) {
        ring.removeSpace(joining.space);
        await saveRing(ring);
      }
      await kvSet('joining', null);
    }
  }
  me.value = info;
  if (fresh) await kvSet('me', info);
  const space = info.spaces[0];
  if (!space) {
    pauseEngine();
    account.value = { status: 'needs-profile', session };
    return;
  }
  ring = ring ?? (await loadRing());
  if (!ring || ring.spaceKeys(space.space_id).length === 0) {
    pauseEngine();
    account.value = { status: 'needs-keys', session, spaceId: space.space_id, slot: space.role };
    return;
  }
  // Keys rotated (ADR 0013, review 0005): what this device trusts only ever
  // moves forward, a rotation whose answer was lost is picked up, keys that
  // never became real are dropped, and only keys whose fingerprints match
  // the server's are used. Without the current ones this device keeps
  // working with what it has, and asks for the key update.
  const floor = await learnFloor(space.space_id, {
    space: space.key_version ?? 1,
    personal: info.user.personal_key_version ?? 1,
    rotatedRev: space.rotated_rev ?? 0,
  });
  await settleStaged(info, space.space_id, floor, fresh);
  if (dropUnconfirmed(ring, space.space_id, floor)) await saveRing(ring);
  const kids = { space: space.kids ?? [], personal: info.user.personal_kids ?? [] };
  const active = activeRing(ring, space.space_id, floor, kids);
  needsNewKeys.value = active.space !== 'ok' || active.personal !== 'ok';
  keyState.value = { space: active.space, personal: active.personal };
  rotation.value = (await kvGet<RotationState>(rotationKey(space.space_id))) ?? null;
  phraseStale.value = !!(await kvGet<boolean>('phrase-stale'));
  phraseKept.value = !!(await kvGet<boolean>('phrase-kept'));
  if (fresh) void acknowledgeKeys(info, space.space_id, floor, active.space);
  if (joinedNow) {
    await afterJoin(joinedNow);
    // Into the shared settings once they've synced, then a new phrase and the
    // safety code. Kept until the code is compared, so a reload doesn't skip
    // it (review 0007, C3).
    await kvSet('starting', {
      kind: 'join',
      space: joinedNow.space,
      name: joinedNow.name,
    } satisfies Starting);
    await saveSetup({ step: 'recovery', joined: true });
    await kvSet('joining', null);
  }
  const engineNow = JSON.stringify([
    space.space_id,
    space.role,
    floor,
    kids,
    active.space,
    active.personal,
  ]);
  if (engineFor !== engineNow) await stopEngine();
  if (!engine) {
    // Anything kept here for another space (this account joined a partner,
    // here or on another device) goes, unsent writes included: the server
    // refuses a push that mixes spaces, so they'd block syncing for good
    // (review 0007, L2 and C5).
    await dropOtherSpaces(space.space_id);
    engine = new SyncEngine({
      ring: active.ring,
      userId: session.user.id,
      deviceId: session.device_id,
      spaceId: space.space_id,
      slot: space.role,
      floor,
      onStaleKeys: () => void refresh(session).catch(() => {}),
      onSynced: () => {
        void completeStart(session).catch(() => {});
        void flushNotices();
        remindersAfterSync();
      },
    });
    engineFor = engineNow;
    await engine.start();
    // Not needed any more; and an earlier version’s sign-out could leave plans in it.
    try {
      localStorage.removeItem('ours-demo-v2');
    } catch {
      // Storage blocked: nothing there.
    }
    // Unsent changes of an ended session are back in line.
    await kvDelete('kept');
    endedSession.value = null;
    const e = engine;
    void startNotifications({
      ring: active.ring,
      spaceId: space.space_id,
      slot: space.role,
      userId: session.user.id,
      partnerId: () =>
        me.value?.spaces
          .find((x) => x.space_id === space.space_id)
          ?.members.find((m) => m.user_id !== session.user.id)?.user_id ?? null,
      synced: () => e.sync(),
      cursor: () => e.cursor(),
    });
    void startFeeds()
      .then(replaceFeedIfAsked)
      .catch(() => {});
  }
  account.value = {
    status: 'ready',
    session,
    spaceId: space.space_id,
    slot: space.role,
    partnerJoined: space.members.length > 1,
  };
  await completeStart(session);
  // A flow that was under way carries on (`joined-flow`: as kept before this).
  if (!setup.value) {
    const kept = await kvGet<Setup>('setup');
    if (kept) setup.value = kept;
    else if (await kvGet<boolean>('joined-flow'))
      await saveSetup({ step: phraseStale.value ? 'recovery' : 'joined', joined: true });
  }
  if (fresh) setPartnerPresent(space.members.length > 1);
  void checkBackup();
  void keepStorage();
  // A rotation that was made but didn't finish re-encrypting carries on.
  if (rotation.value?.stage === 'securing') void finishSecuring();
}

/**
 * Asks the browser to keep this site's storage, which holds the keys, when
 * the device runs low on space. Without it, a browser may clear it like a
 * cache, and the next visit asks for a device link or the recovery phrase.
 * Browsers decide for themselves (some grant it at once, some after use, an
 * installed app usually always); asking is harmless either way.
 */
async function keepStorage(): Promise<void> {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
      await navigator.storage.persist();
    }
  } catch {
    // Not supported here: nothing to do.
  }
}

export const syncNow = () => engine?.sync();
/** Sends the changes the server refused once more. */
export const retryRefused = () => engine?.retryRefused();
/** Whether this device has everything the server had, as of the last sync. */
export const caughtUp = () => engine?.caughtUp() ?? false;
/** Tries again to store a change this device wouldn't take. */
export const retrySave = () => engine?.save();

/** Before another engine takes over: what this one was still storing is stored first. */
async function stopEngine(): Promise<void> {
  const e = engine;
  engine = null;
  if (!e) return;
  await e.save();
  e.stop(true);
}

/** The account has no space, or no keys, on this device: nothing of it stays on screen. */
function pauseEngine(): void {
  if (!engine) return;
  engine.stop();
  engine = null;
  stopNotifications();
  stopFeeds();
}

/**
 * Another window of the app signed out, signed in, or changed keys. Signed
 * out: the device is empty, so this window mustn't write to it again.
 */
let listening = false;
function listenToTabs(): void {
  if (listening) return;
  listening = true;
  onTabMessage((m) => {
    if (leaving) return;
    if (m.type === 'signed-out') void leave(m.hash);
    if (m.type === 'account' && !busy)
      void inTurn(async () => {
        const session = await kvGet<Session>('session');
        if (!session) return;
        setToken(session.token);
        await stopEngine();
        ring = await loadRing();
        return session;
      })
        .then((session) => session && refresh(session))
        .catch(() => {});
  });
}

/* ---------- setup, step by step ---------- */

/**
 * Where a new member is in setup, kept on this device so a reload carries on
 * there instead of skipping the recovery phrase or the safety code.
 */
export interface Setup {
  step: 'recovery' | 'invite' | 'joined' | 'passkey';
  /** Joined a partner's space: the safety code comes next, not an invite. */
  joined: boolean;
  /** Opened from the banner to save the phrase, nothing after it. */
  only?: boolean;
}
export const setup = signal<Setup | null>(null);

export async function saveSetup(next: Setup | null): Promise<void> {
  setup.value = next;
  await kvSet('setup', next).catch(() => {});
  if (!next) await kvSet('joined-flow', false).catch(() => {});
}

/**
 * No recovery phrase is saved for this account, as far as the server knows:
 * the phrase it last saw, or its absence, is remembered on the device so the
 * banner is there offline too. Unknown (never asked, no answer) shows nothing.
 */
export const backupMissing = signal(false);

let backupAsked = false;
async function checkBackup(): Promise<void> {
  if (backupAsked) return;
  backupAsked = true;
  const known = await kvGet<'missing' | 'saved'>('backup').catch(() => undefined);
  backupMissing.value = known === 'missing';
  if (known === 'saved') return;
  // Not known, or missing: it may have been saved on another device since.
  try {
    await api('/keys/backup');
    await setBackup('saved');
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) await setBackup('missing');
    else backupAsked = false;
  }
}

async function setBackup(state: 'missing' | 'saved'): Promise<void> {
  backupMissing.value = state === 'missing';
  await kvSet('backup', state).catch(() => {});
}

/* ---------- sign-in ---------- */

/**
 * A sign-in link waiting for a tap. Opening the page never uses the link by
 * itself: link previews (press and hold on an iPhone) and email link checkers
 * load pages too, and would use up a link that works only once.
 */
export const signInLink = signal<string | null>(null);

/**
 * If the address is a magic link (#signin=<token>), reads the token once,
 * removes it from history and keeps it for `signInWithLink`. Works on page
 * load and when the link is opened in a tab where the app is already running.
 */
export function takeSignInLink(): 'none' | 'kept' | 'signed-in' {
  const token = /^#signin=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
  if (!token) return 'none';
  history.replaceState(null, '', `${location.pathname}${location.search}#start`);
  // Already signed in here: never offer to swap accounts underneath the
  // running one (a shared device, or someone else's link). Sign out first.
  if (account.value.status !== 'none') return 'signed-in';
  signInLink.value = token;
  return 'kept';
}

export const ALREADY_SIGNED_IN =
  'You’re already signed in on this device. To use another account, sign out in Settings first.';

/** Signed in, but the account didn't finish loading (offline, say). */
export class SignedInButNotLoaded extends Error {}

/** What to tell someone whose sign-in link didn't work, by what actually went wrong. */
export function signInErrorText(err: unknown): string {
  if (err instanceof SignedInButNotLoaded)
    return 'You’re signed in, but your account didn’t finish loading. Check your connection, then try again.';
  // The server says whether the link was used, expired or not recognised.
  if (err instanceof ApiError && err.code === 'signups_closed' && err.message === err.code)
    return 'New accounts need an invite from your partner right now.';
  if (err instanceof ApiError && err.status === 0)
    return 'Couldn’t reach Ours. Check your connection and try again: the link still works.';
  if (err instanceof ApiError) return err.message;
  return 'Something went wrong. Try again.';
}

/** Signs in with the waiting link (after a tap). Throws with a reason. */
export async function signInWithLink(): Promise<void> {
  const token = signInLink.value;
  if (!token) return;
  try {
    await verifyEmail(token);
    signInLink.value = null;
  } catch (err) {
    // Offline, rate limited or a server hiccup: the link may still work, so
    // keep it for another tap. Refused (used, expired, closed): drop it.
    const retry =
      err instanceof ApiError && (err.status === 0 || err.status === 429 || err.status >= 500);
    if (!retry) signInLink.value = null;
    throw err;
  }
}

export async function startEmail(
  email: string,
  acceptTerms: boolean,
  turnstile?: string,
): Promise<void> {
  // This tab's invite, or one kept for this same address; never one kept for
  // someone else's, which the server would tie to this link (review 0007, Q1).
  const kept = keptInvite();
  const own =
    pendingInvite() ?? (kept && kept.email === email.trim().toLowerCase() ? kept.fragment : null);
  let invite: string | undefined;
  try {
    invite = own ? parseInviteFragment(own).inviteId : undefined;
  } catch {
    invite = undefined;
  }
  keepInviteFor(email);
  await api('/auth/email/start', {
    auth: false,
    body: {
      email,
      accept_terms: acceptTerms,
      ...(invite ? { invite } : {}),
      ...(turnstile ? { turnstile } : {}),
    },
  });
}

export async function verifyEmail(token: string): Promise<{ newUser: boolean }> {
  // Only this tab's invite: the server uses the one given when the link was
  // asked for, so one kept for someone else's address is never sent (I11).
  const invite = tabInviteId();
  return signedIn(
    await api<EmailSignIn>('/auth/email/verify', {
      auth: false,
      body: { token, device_label: deviceLabel(), ...(invite ? { invite } : {}) },
    }),
  );
}

/** Signs in with the six-digit code from the email, typed where it was asked for. */
export async function verifyCode(email: string, code: string): Promise<{ newUser: boolean }> {
  const invite = tabInviteId();
  return signedIn(
    await api<EmailSignIn>('/auth/email/code', {
      auth: false,
      body: {
        email: email.trim(),
        code,
        device_label: deviceLabel(),
        ...(invite ? { invite } : {}),
      },
    }),
  );
}

type EmailSignIn = Session & { new_user: boolean; expires_at: number };

async function signedIn(res: EmailSignIn): Promise<{ newUser: boolean }> {
  const session: Session = { token: res.token, user: res.user, device_id: res.device_id };
  claimKeptInvite(res.user.email);
  try {
    // Start's "waiting for a code" note: done with, however you got in.
    sessionStorage.removeItem('ours.signin-waiting');
  } catch {
    // Storage blocked: nothing was kept.
  }
  await begin(session);
  return { newUser: res.new_user };
}

/** Starts this device's session. */
async function begin(session: Session): Promise<void> {
  // Changes an ended session kept here are for the same person only.
  const kept = await kvGet<Kept>('kept');
  if (kept && kept.userId !== session.user.id) await dropKept();
  endedSession.value = null;
  await kvSet('session', session);
  setToken(session.token);
  try {
    await refresh(session);
  } catch {
    // Signed in and the session is kept: trying again finishes this.
    account.value = { status: 'loading', failed: true };
    throw new SignedInButNotLoaded();
  }
  tellTabs({ type: 'account' });
}

export async function signInWithPasskey(): Promise<void> {
  const { startAuthentication } = await import('@simplewebauthn/browser');
  const opts = await api<{
    challenge_id: string;
    options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
  }>('/auth/passkey/login/options', { auth: false, body: {} });
  // The same touch can unlock this account's keys, if the passkey was set up
  // for it (ADR 0015): ask the passkey for its unlock secret too.
  const response = await startAuthentication({
    optionsJSON: { ...opts.options, extensions: { ...opts.options.extensions, ...prfRequest() } },
  });
  const prf = takePrf(response.clientExtensionResults);
  // Used only if the person was verified (face, fingerprint or passcode), not
  // just present: some providers skip it when asked nicely (review 0006, M2).
  const verified = userVerified(fromBase64Url(response.response.authenticatorData));
  try {
    const res = await api<Session>('/auth/passkey/login/verify', {
      auth: false,
      body: { challenge_id: opts.challenge_id, response, device_label: deviceLabel() },
    });
    const session: Session = { token: res.token, user: res.user, device_id: res.device_id };
    claimKeptInvite(res.user.email);
    await begin(session);
    if (prf && verified && me.value?.passkey_unlock && account.value.status === 'needs-keys')
      await unlockWith(response.id, prf).catch(() => {
        // Not set up for this passkey: the Welcome back screen offers the rest.
      });
  } finally {
    prf?.fill(0);
  }
}

export async function addPasskey(): Promise<void> {
  const { startRegistration } = await import('@simplewebauthn/browser');
  const opts = await api<{
    challenge_id: string;
    options: Parameters<typeof startRegistration>[0]['optionsJSON'];
  }>('/auth/passkey/register/options', { body: {} });
  // Made able to unlock keys later (ADR 0015): some passkeys, like security
  // keys, only answer PRF requests if asked for it when they're created.
  const response = await startRegistration({
    optionsJSON: {
      ...opts.options,
      extensions: { ...opts.options.extensions, prf: {} } as NonNullable<
        typeof opts.options.extensions
      >,
    },
  });
  // Whether its app can give an unlock secret, so the list can say which
  // passkeys can unlock. Only that yes or no is sent: never any secret.
  const results = response.clientExtensionResults as { prf?: { enabled?: unknown } };
  const enabled = results.prf?.enabled;
  takePrf(results);
  await api('/auth/passkey/register/verify', {
    body: {
      challenge_id: opts.challenge_id,
      response,
      ...(typeof enabled === 'boolean' ? { prf_enabled: enabled } : {}),
    },
  });
}

function deviceLabel(): string {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua)
    ? 'iPhone'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac/.test(ua)
        ? 'Mac'
        : /Windows/.test(ua)
          ? 'Windows'
          : 'Browser';
  return os;
}

/**
 * Signs out and removes everything from this device. Without the recovery
 * phrase or another device, private data can't come back, so the UI warns
 * first. Ends with a fresh page, so nothing of the account stays in memory.
 */
export async function signOut(callServer = true): Promise<void> {
  if (leaving) return;
  leaving = true;
  engine?.stop();
  engine = null;
  ring = null;
  stopNotifications();
  stopFeeds();
  // The device first: it must not wait for the network.
  await erase();
  tellTabs({ type: 'signed-out', hash: '' });
  await atMost(
    5_000,
    (async () => {
      // The push subscription belongs to this device's session.
      await unsubscribeLocally().catch(() => {});
      if (!callServer) return;
      await api('/push/subscription', { method: 'DELETE' }).catch(() => {});
      await api('/auth/logout', { body: {} }).catch(() => {});
    })(),
  );
  await leave('');
}

/** Deletes the account and everything only this person can read, then signs out. */
export async function deleteAccount(): Promise<void> {
  await api('/me', { method: 'DELETE' });
  await signOut(false);
}

/**
 * The server no longer knows this session. It can't say whether the device
 * was removed (lost or stolen, say) or only unused for too long, so both are
 * treated as the first: the keys and everything readable with them go at
 * once. Changes that were never sent stay, encrypted with the keys that just
 * went: nobody can read them here, and if the same person signs in again and
 * gets their keys back, they're sent.
 */
async function endSession(): Promise<void> {
  if (leaving) return;
  leaving = true;
  const user = (await kvGet<Session>('session').catch(() => undefined))?.user.id;
  // A change made in the last moment, on its way to storage.
  await atMost(1_000, engine?.save() ?? Promise.resolve());
  engine?.stop();
  engine = null;
  ring = null;
  stopNotifications();
  stopFeeds();
  await erase(user);
  tellTabs({ type: 'signed-out', hash: '#start' });
  await atMost(2_000, unsubscribeLocally());
  await leave('#start');
}
whenSignedOut(() => void endSession());

/** Forgets the changes kept from an ended session, when the person says so. */
export async function forgetEnded(): Promise<void> {
  await dropKept();
  endedSession.value = null;
}

const atMost = (ms: number, work: Promise<unknown>) =>
  Promise.race([work.catch(() => {}), new Promise<void>((done) => setTimeout(done, ms))]);

/** What this device kept outside the database: drafts, invites, how things were folded. */
function clearLocal(): void {
  for (const box of ['localStorage', 'sessionStorage'] as const) {
    try {
      for (const key of Object.keys(window[box]))
        if (/^ours[-.]/.test(key) && key !== 'ours-theme') window[box].removeItem(key);
    } catch {
      // Storage blocked: nothing was kept.
    }
  }
}

/** Empties this window and opens the app afresh. Never returns: the page reloads. */
async function leave(hash: string): Promise<void> {
  leaving = true;
  stopStorage();
  engine?.stop();
  engine = null;
  setToken(null);
  clearStore();
  clearLocal();
  history.replaceState(null, '', `${location.pathname}${hash}`);
  location.reload();
  await new Promise(() => {});
}

/* ---------- creating a space ---------- */

/**
 * A space being created or joined, kept on the device from before the server
 * is asked until the shared settings have this person's name in them. If the
 * answer is lost, the same request is sent again with the same keys, and the
 * server gives the same answer.
 */
interface Starting {
  kind: 'create' | 'join';
  space: string;
  name: string;
  inviteId?: string;
}

/** The name typed before, when setup is tried again after a lost answer. */
export const startingName = async () =>
  (await kvGet<Starting>('starting').catch(() => undefined))?.name ?? '';

/** First person: create the space, the keys and the shared settings. */
export async function createSpace(name: string): Promise<void> {
  const state = account.value;
  if (state.status !== 'needs-profile') throw new Error('Not ready to create a space');
  const before = await kvGet<Starting>('starting');
  if (before && (await landed(state.session, before, name))) return;
  let starting: Starting;
  if (before?.kind === 'create' && ring?.spaceKeys(before.space).length) {
    starting = { ...before, name };
  } else {
    starting = {
      kind: 'create',
      space: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
      name,
    };
    const r = new KeyRing(state.session.user.id);
    r.addPersonalKey({ version: 1, key: generateKey() });
    r.addSpaceKey(starting.space, { version: 1, key: generateKey() });
    await saveRing(r);
    ring = r;
  }
  await kvSet('starting', starting);
  await sendStarting(state.session, () => api('/spaces', { body: { id: starting.space } }));
}

/** Whether the last try went through after all, though its answer never came. */
async function landed(session: Session, before: Starting, name: string): Promise<boolean> {
  await kvSet('starting', { ...before, name });
  await refresh(session);
  return account.value.status !== 'needs-profile';
}

/** Sends the request that makes someone a member, then sets this device up. */
async function sendStarting(session: Session, send: () => Promise<unknown>): Promise<void> {
  try {
    await send();
  } catch (err) {
    // A clear "no": forget it, so the next try starts clean. No answer: it
    // may have happened, so the next try sends the same again.
    if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429)
      await kvSet('starting', null);
    throw err;
  }
  await setBackup('missing');
  await refresh(session);
  tellTabs({ type: 'account' });
}

let completing = false;
/**
 * A new member's name goes into the shared settings: at once in a new space,
 * and only when the partner's settings have arrived in a joined one, so there
 * are never two sets of settings.
 */
async function completeStart(session: Session): Promise<void> {
  const state = account.value;
  if (completing || state.status !== 'ready' || !engine) return;
  completing = true;
  try {
    const s = await kvGet<Starting>('starting');
    if (!s) return;
    if (s.space !== state.spaceId) {
      await kvSet('starting', null);
      return;
    }
    if (!setup.value && !(await kvGet<Setup>('setup')))
      await saveSetup({ step: 'recovery', joined: s.kind === 'join' });
    if (s.kind === 'join' && !engine.caughtUp()) return;
    const known = settings.value.members?.[state.slot];
    if (known?.user_id !== session.user.id || !known.name)
      joinSettings(state.slot, s.name, session.user.id, s.kind === 'join');
    await engine.save();
    await kvSet('starting', null);
  } finally {
    completing = false;
  }
}

/** The recovery phrase's word list is big, and opening the app doesn't need it. */
const phraseCode = () => import('@ours/core/crypto/recovery');

/**
 * Seals a key ring (this device's, unless given) with the recovery phrase and
 * stores it as the next backup version.
 */
export async function saveBackup(words: string[], over: KeyRing | null = ring): Promise<void> {
  if (!over) throw new Error('No keys on this device');
  if (over === ring && phraseBlocked()) throw new Error(FINISH_KEYS);
  const { recoveryKeyFromPhrase, sealBackup } = await phraseCode();
  const rk = recoveryKeyFromPhrase(words);
  let version = 1;
  try {
    version = (await api<{ version: number }>('/keys/backup')).version + 1;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) throw err;
  }
  const sealed = sealBackup(rk, over, version);
  await api('/keys/backup', {
    method: 'PUT',
    body: {
      version,
      wrapped: { nonce: toBase64Url(sealed.nonce), ciphertext: toBase64Url(sealed.ciphertext) },
    },
  });
  await setBackup('saved');
  // A backup over this device's own ring holds every key it uses now.
  if (over === ring) {
    phraseStale.value = false;
    await kvSet('phrase-stale', false);
  }
}

const FINISH_KEYS =
  'Finish changing your keys first: the phrase you just saved is the one that holds the new ones.';

/**
 * A change of keys is under way and its new phrase is (or may be) saved.
 * Another phrase now would replace the only copy of the new keys.
 */
export function phraseBlocked(): boolean {
  const st = rotation.value;
  return st?.stage === 'staged' && (st.backup || !!st.tried);
}

/**
 * Whether these words open this account's current backup (checked before an
 * encrypted export). Throws when it couldn't be checked, which says nothing
 * about the words.
 */
export async function isCurrentPhrase(words: (string | null)[]): Promise<boolean> {
  const state = account.value;
  if (state.status !== 'ready') return false;
  const { openBackup, recoveryKeyFromPhrase } = await phraseCode();
  const backup = await api<{ version: number; wrapped: { nonce: string; ciphertext: string } }>(
    '/keys/backup',
  );
  try {
    openBackup(recoveryKeyFromPhrase(words), state.session.user.id, backup.version, {
      nonce: fromBase64Url(backup.wrapped.nonce),
      ciphertext: fromBase64Url(backup.wrapped.ciphertext),
    });
    return true;
  } catch {
    return false;
  }
}

/** Makes an invite link for the partner. The secret exists only in the link. */
export async function invitePartner(): Promise<string> {
  const state = account.value;
  if (state.status !== 'ready' || !ring) throw new Error('Not ready');
  const name = settings.value.members?.[state.slot]?.name;
  // Whoever joins next starts unasked: a former partner's feed consent
  // doesn't pass to them (review 0004 re-check, N5).
  const other = state.slot === 'a' ? 'b' : 'a';
  const shares = settings.value.feed_share_busy;
  if (shares?.[other]) updateSettings({ feed_share_busy: { ...shares, [other]: false } });
  const created = createPartnerInvite({
    space_id: state.spaceId,
    keys: ring.spaceKeys(state.spaceId),
    ...(name ? { inviter_name: name } : {}),
  });
  const res = await api<{ id: string }>('/invites', {
    body: {
      kind: 'partner',
      space_id: state.spaceId,
      wrapped: {
        nonce: toBase64Url(created.wrapped.nonce),
        ciphertext: toBase64Url(created.wrapped.ciphertext),
      },
    },
  });
  return `${new URL('join/', location.href.split('#')[0]).href}#${formatInviteFragment(res.id, created.secret)}`;
}

/** Partner: open the pending invite, join the space and set up keys. */
export async function acceptInvite(name: string): Promise<void> {
  const fragment = pendingInvite();
  const state = account.value;
  if (!fragment || state.status !== 'needs-profile') throw new Error('No invite to accept');
  const { inviteId, secret } = parseInviteFragment(fragment);
  const before = await kvGet<Starting>('starting');
  if (before && (await landed(state.session, before, name))) return;
  let starting: Starting;
  if (before?.inviteId === inviteId && ring?.spaceKeys(before.space).length) {
    // Sent before, and the answer was lost: the invite may be used up, but
    // its keys are here, and accepting it again gives the same answer.
    starting = { ...before, name };
  } else {
    const inv = await api<{ space_id: string; wrapped: { nonce: string; ciphertext: string } }>(
      `/invites/${inviteId}`,
    );
    const payload = openPartnerInvite(secret, inv.space_id, {
      nonce: fromBase64Url(inv.wrapped.nonce),
      ciphertext: fromBase64Url(inv.wrapped.ciphertext),
    });
    const r = new KeyRing(state.session.user.id);
    r.addPersonalKey({ version: 1, key: generateKey() });
    for (const k of payload.keys) r.addSpaceKey(payload.space_id, k);
    await saveRing(r);
    ring = r;
    starting = { kind: 'join', space: payload.space_id, name, inviteId };
  }
  await kvSet('starting', starting);
  await sendStarting(state.session, async () => {
    await api(`/invites/${inviteId}/accept`, { body: {} });
    setPendingInvite(null);
  });
}

/** Adds a new member to the shared settings (merged field-wise with the partner's). */
function joinSettings(slot: Slot, name: string, userId: string, joined: boolean): void {
  updateSettings({
    members: { ...settings.value.members, [slot]: { name, color: COLORS[slot], user_id: userId } },
    // Joining doesn't agree to anything a former partner had agreed to (N5).
    // No week_start: weeks start as the region does until one of you picks.
    ...(joined ? { feed_share_busy: { ...settings.value.feed_share_busy, [slot]: false } } : {}),
  });
}

/** New device: restore keys from the recovery phrase. */
export async function restoreFromPhrase(words: string[]): Promise<void> {
  const state = account.value;
  if (state.status !== 'needs-keys') throw new Error('Not needed');
  const { openBackup, recoveryKeyFromPhrase } = await phraseCode();
  const backup = await api<{ version: number; wrapped: { nonce: string; ciphertext: string } }>(
    '/keys/backup',
  );
  const r = openBackup(recoveryKeyFromPhrase(words), state.session.user.id, backup.version, {
    nonce: fromBase64Url(backup.wrapped.nonce),
    ciphertext: fromBase64Url(backup.wrapped.ciphertext),
  });
  await saveRing(r);
  ring = r;
  await setBackup('saved');
  await refresh(state.session);
  tellTabs({ type: 'account' });
}

/** Existing device: make a link that hands this device's keys to a new one. */
export async function linkDevice(): Promise<string> {
  if (!ring) throw new Error('No keys');
  const created = createDeviceInvite(ring);
  const res = await api<{ id: string }>('/invites', {
    body: {
      kind: 'device',
      wrapped: {
        nonce: toBase64Url(created.wrapped.nonce),
        ciphertext: toBase64Url(created.wrapped.ciphertext),
      },
    },
  });
  return `${new URL('join/', location.href.split('#')[0]).href}#${formatInviteFragment(res.id, created.secret)}`;
}

/** New device: receive keys from a device link. */
export async function acceptDeviceLink(fragment: string): Promise<void> {
  const state = account.value;
  if (state.status !== 'needs-keys') throw new Error('Not needed');
  const { inviteId, secret } = parseInviteFragment(fragment);
  const inv = await api<{ wrapped: { nonce: string; ciphertext: string } }>(`/invites/${inviteId}`);
  const r = openDeviceInvite(secret, state.session.user.id, {
    nonce: fromBase64Url(inv.wrapped.nonce),
    ciphertext: fromBase64Url(inv.wrapped.ciphertext),
  });
  await api(`/invites/${inviteId}/accept`, { body: {} });
  await saveRing(r);
  ring = r;
  setPendingInvite(null);
  await refresh(state.session);
  tellTabs({ type: 'account' });
}

/* ---------- key rotation (ADR 0013, review 0005) ---------- */

/**
 * Where a rotation stands, kept on this device so it can carry on after a
 * reload or a lost answer (review 0005, H2 and M2):
 * - staged: new keys made and kept apart (never used to seal anything);
 *   `backup` once the new phrase's backup holds them;
 * - securing: the server made them current; re-encrypting what's left.
 */
export type RotationState =
  | {
      stage: 'staged';
      spaceFrom: number;
      personalFrom: number;
      /** The new phrase's backup is saved (or `tried`: it may have been). */
      backup: boolean;
      tried?: boolean;
    }
  | { stage: 'securing'; version: number };

export const rotation = signal<RotationState | null>(null);
/** Live records still under old keys, as the server counts them (M2). */
export const rotationLeft = signal<{ space: number; mine: number } | null>(null);
/** Whether this device holds the current keys, and if not, why. */
export const keyState = signal<{ space: KeyState; personal: KeyState }>({
  space: 'ok',
  personal: 'ok',
});
/** The recovery phrase's backup lacks keys this device now uses (M3). */
export const phraseStale = signal(false);
/** The space key version both people last confirmed comparing safety codes for (I3). */
export const comparedVersion = signal(1);
/**
 * The new phrase's backup was saved but the rotation didn't happen: that
 * phrase is now the one that restores this account (re-review N4).
 */
export const phraseKept = signal(false);
/** A calendar feed link made to replace one a lost phone may follow (L7). */
export const replacedFeed = signal<string | null>(null);

const rotationKey = (spaceId: string) => `rotation:${spaceId}`;
const floorKey = (spaceId: string) => `floor:${spaceId}`;
const comparedKey = (spaceId: string) => `compared:${spaceId}`;
const REKEY_WINDOW_MS = 14 * 86_400_000;

async function setRotation(spaceId: string, state: RotationState | null): Promise<void> {
  rotation.value = state;
  await kvSet(rotationKey(spaceId), state);
}

/** Merges the server's floor into the one this device keeps, and stores it (M6). */
async function learnFloor(
  spaceId: string,
  server: { space: number; personal: number; rotatedRev: number },
): Promise<Floor> {
  const prev = await kvGet<Floor>(floorKey(spaceId));
  const next = mergeFloor(prev, server);
  if (JSON.stringify(prev) !== JSON.stringify(next)) await kvSet(floorKey(spaceId), next);
  comparedVersion.value = (await kvGet<number>(comparedKey(spaceId))) ?? 1;
  return next;
}

/** Whose action is needed for this device to get the new keys. */
export function newKeysFrom(): 'partner' | 'my-device' | null {
  if (!needsNewKeys.value) return null;
  return keyState.value.personal !== 'ok' ? 'my-device' : 'partner';
}

/** Restarts sync with the current ring, re-reading everything this device has stored. */
async function restartSync(session: Session): Promise<void> {
  await stopEngine();
  await refresh(session);
  tellTabs({ type: 'account' });
}

const newestOf = (
  staged: KeyRing,
  spaceId: string,
  st: { spaceFrom: number; personalFrom: number },
) => ({
  space: staged.spaceKeys(spaceId).find((k) => k.version === st.spaceFrom + 1),
  personal: staged.personalKeys().find((k) => k.version === st.personalFrom + 1),
});

/**
 * A rotation whose keys were made here but whose answer never came back
 * (H1): if the server's fingerprints show it landed, the keys join the ring;
 * if the versions moved on without it, or no backup was made yet, they're
 * dropped; otherwise they wait for "Try again".
 */
async function settleStaged(
  info: MeResponse,
  spaceId: string,
  floor: Floor,
  fresh: boolean,
): Promise<void> {
  const st = await kvGet<RotationState>(rotationKey(spaceId));
  if (st?.stage !== 'staged' || !ring) return;
  const staged = await loadRing('staged');
  const space = info.spaces.find((x) => x.space_id === spaceId);
  const outcome = staged
    ? stagedOutcome(staged, spaceId, st, {
        space: floor.space,
        personal: floor.personal,
        spaceKids: space?.kids ?? [],
        personalKids: info.user.personal_kids ?? [],
      })
    : 'drop';
  const action = staged ? stagedAction(st, outcome, fresh) : 'drop';
  if (staged && action === 'commit') {
    await commitStaged(staged, spaceId, st, space?.rotated_rev ?? 0);
    // The engine running now seals under the old keys: start a new one (N2).
    await stopEngine();
    return;
  }
  // Dropped only on a fresh answer: another rotation won, or the new backup
  // was never confirmed (the person is told if it may exist, R3).
  if (action === 'drop') await dropRotation(spaceId, st);
}

/** Forgets a rotation that didn't happen, saying so if its phrase is now the one (N4). */
async function dropRotation(spaceId: string, st: { backup: boolean; tried?: boolean }) {
  await dropStaged();
  await setRotation(spaceId, null);
  if (st.backup || st.tried) {
    phraseKept.value = true;
    await kvSet('phrase-kept', true);
  }
}

export async function dismissPhraseKept(): Promise<void> {
  phraseKept.value = false;
  await kvSet('phrase-kept', false);
}

/** The server confirmed: the new keys join the ring and are used from now on. */
async function commitStaged(
  staged: KeyRing,
  spaceId: string,
  st: { spaceFrom: number; personalFrom: number },
  rotatedRev: number,
): Promise<void> {
  if (!ring) return;
  const next = copyRing(ring);
  next.mergeFrom(staged);
  await saveRing(next);
  ring = next;
  await dropStaged();
  // Never lower than a floor learned since (re-review 2, Info).
  const floor = mergeFloor(await kvGet<Floor>(floorKey(spaceId)), {
    space: st.spaceFrom + 1,
    personal: st.personalFrom + 1,
    rotatedRev,
  });
  await kvSet(floorKey(spaceId), floor);
  await setRotation(spaceId, { stage: 'securing', version: floor.space });
  // The server dropped reminders sealed under the old key: send them again (L2).
  await forgetReminders();
  // And every passkey unlock (ADR 0015): they're set up again on purpose.
  await kvSet('unlocks-made', {});
  unlocksMadeHere.value = {};
  passkeyUnlocks.value = [];
  // The backup was made over these keys before the server moved.
  phraseStale.value = false;
  await kvSet('phrase-stale', false);
  // A lost phone may follow the busy feed: its link is replaced once the
  // feed's state is known, at this start or the next (L7).
  await kvSet('replace-feed', true);
}

/** Replaces the feed link after a rotation, if the feed is on (L7). */
async function replaceFeedIfAsked(): Promise<void> {
  if (!(await kvGet<boolean>('replace-feed'))) return;
  if (feedOn.value) replacedFeed.value = await newFeedLink();
  await kvSet('replace-feed', false);
}

/** Why this device can't start a rotation now, or null if it can. */
export function rotationBlocked(): string | null {
  const state = account.value;
  const info = me.value;
  if (state.status !== 'ready' || !ring || !info) return 'Not ready yet.';
  // A device missing keys would leave gaps in the new ring (L3).
  if (needsNewKeys.value) return 'This device needs the current keys before it can make new ones.';
  if (info.spaces.length > 1) return 'Leave your other spaces before changing keys.';
  if (rotation.value?.stage === 'securing') return 'Still re-encrypting from the last change.';
  return null;
}

/** True when changing keys needs a fresh passkey check first (M4). */
export function needsConfirm(): boolean {
  const info = me.value;
  return !!info && info.passkeys > 0 && Date.now() - (info.signed_in_at ?? 0) > 9 * 60_000;
}

/** Confirms it's you with a passkey, in this session (no new device or sign-in). */
export async function confirmItsYou(): Promise<void> {
  const { startAuthentication } = await import('@simplewebauthn/browser');
  const opts = await api<{
    challenge_id: string;
    options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
  }>('/auth/passkey/reauth/options', { body: {} });
  const response = await startAuthentication({ optionsJSON: opts.options });
  await api('/auth/passkey/reauth/verify', {
    body: { challenge_id: opts.challenge_id, response },
  });
  if (me.value) me.value = { ...me.value, signed_in_at: Date.now() };
}

/**
 * Step 1 (H2, M2): once this device has fully synced, make the new keys
 * (kept apart, unused) and a new recovery phrase. Nothing changes on the
 * server yet, and nothing is sealed under the new keys.
 */
export async function prepareRotation(): Promise<string[]> {
  const blocked = rotationBlocked();
  if (blocked) throw new Error(blocked);
  const state = account.value;
  if (state.status !== 'ready') throw new Error('Not ready yet.');
  if (!(await engine?.settle()))
    throw new Error('Finish syncing first: this device needs to be online and up to date.');
  const info = await api<MeResponse>('/me');
  me.value = info;
  const space = info.spaces.find((x) => x.space_id === state.spaceId);
  const spaceFrom = space?.key_version ?? 1;
  const personalFrom = info.user.personal_key_version ?? 1;
  // Checked again against the server's versions now, not when the app
  // started: the partner may have rotated since (re-review N3).
  const floor = await learnFloor(state.spaceId, {
    space: spaceFrom,
    personal: personalFrom,
    rotatedRev: space?.rotated_rev ?? 0,
  });
  const held = ring
    ? activeRing(ring, state.spaceId, floor, {
        space: space?.kids ?? [],
        personal: info.user.personal_kids ?? [],
      })
    : null;
  if (held?.space !== 'ok' || held.personal !== 'ok' || floor.space !== spaceFrom)
    throw new Error('This device needs the current keys before it can make new ones.');
  // Loaded first: once new keys are staged, there must be a phrase for them.
  const { generateRecoveryPhrase } = await phraseCode();
  const staged = new KeyRing(state.session.user.id);
  staged.addSpaceKey(state.spaceId, { version: spaceFrom + 1, key: generateKey() });
  staged.addPersonalKey({ version: personalFrom + 1, key: generateKey() });
  await saveRing(staged, 'staged');
  await setRotation(state.spaceId, { stage: 'staged', spaceFrom, personalFrom, backup: false });
  return generateRecoveryPhrase();
}

/**
 * Step 2 (H2): back up the old and new keys under the new phrase, and only
 * then ask the server to make the new keys current. Whatever happens after,
 * the new phrase restores everything.
 */
export function commitRotation(words: string[]): Promise<void> {
  return oneAtATime(() => commitRotationNow(words));
}

async function commitRotationNow(words: string[]): Promise<void> {
  const state = account.value;
  if (state.status !== 'ready' || !ring) throw new Error('Not ready yet.');
  const st = rotation.value;
  const staged = await loadRing('staged');
  if (st?.stage !== 'staged' || !staged)
    throw new Error('Start again: the new keys weren’t found.');
  if (st.backup) {
    // A second press after an error: check whether the first one landed (N1).
    await retryRotationNow();
    return;
  }
  const full = copyRing(ring);
  full.mergeFrom(staged);
  // Marked first: if the answer is lost, the backup may already hold them (N4).
  await setRotation(state.spaceId, { ...st, tried: true });
  await saveBackup(words, full);
  await setRotation(state.spaceId, { ...st, tried: true, backup: true });
  await sendRotation(state.session, state.spaceId, staged, st);
}

/** After a lost answer or a network error: check whether it landed, else send it again. */
export function retryRotation(): Promise<void> {
  return oneAtATime(retryRotationNow);
}

async function retryRotationNow(): Promise<void> {
  const state = account.value;
  if (state.status !== 'ready') throw new Error('Not ready yet.');
  await refresh(state.session);
  const st = rotation.value;
  if (st?.stage !== 'staged') return; // it had landed: refresh carried on from there
  const staged = await loadRing('staged');
  if (!staged) throw new Error('Start again: the new keys weren’t found.');
  await sendRotation(state.session, state.spaceId, staged, st);
}

/** Gives up a rotation the server hasn't made current. The keys are forgotten. */
export async function abandonRotation(): Promise<void> {
  const state = account.value;
  if (state.status !== 'ready' || rotation.value?.stage !== 'staged') return;
  await dropStaged();
  await setRotation(state.spaceId, null);
}

async function sendRotation(
  session: Session,
  spaceId: string,
  staged: KeyRing,
  st: { spaceFrom: number; personalFrom: number },
): Promise<void> {
  const k = newestOf(staged, spaceId, st);
  if (!k.space || !k.personal) throw new Error('Start again: the new keys weren’t found.');
  let res: { rotated_rev: number };
  try {
    res = await api<{ rotated_rev: number }>(`/spaces/${spaceId}/rotate`, {
      body: {
        space_from: st.spaceFrom,
        personal_from: st.personalFrom,
        space_kid: keyId('space', spaceId, k.space.version, k.space.key),
        personal_kid: keyId('user', staged.userId, k.personal.version, k.personal.key),
      },
    });
  } catch (err) {
    const why =
      err instanceof ApiError && err.status >= 400 && err.status < 500 ? refusal(err.code) : null;
    if (why === 'check') {
      // Refused: maybe because an earlier try landed and its answer was lost
      // (re-review N1). Ask the server what happened; only a fresh answer
      // can drop anything (re-review 2, R1).
      await refresh(session);
      const now = rotation.value;
      if (now?.stage === 'securing') return; // it had landed
      if (!now)
        throw new Error(
          'Keys were changed on another device first. Your new recovery phrase is the one to keep.',
        );
      throw new Error('Couldn’t confirm the change. Check your connection and try again.');
    }
    // It can't go ahead (another space joined since).
    if (why === 'drop') await dropRotation(spaceId, { backup: true });
    // A passkey check needed, switched off, offline or a lost answer: the
    // keys and the new phrase stay for "Try again" (R2), which checks first.
    throw err;
  }
  await commitStaged(staged, spaceId, st, res.rotated_rev);
  await restartSync(session);
  void finishSecuring();
}

let busy: Promise<void> | null = null;
/** Presses while a call is running join it instead of sending another (N1). */
function oneAtATime(fn: () => Promise<void>): Promise<void> {
  busy ??= fn().finally(() => {
    busy = null;
  });
  return busy;
}

let securing = false;

/**
 * Step 3 (M2): re-seal everything under the new keys, then ask the server
 * how much is still under old ones, until nothing is. Resumes on every start
 * until done.
 */
async function finishSecuring(): Promise<void> {
  const state = account.value;
  if (state.status !== 'ready' || securing) return;
  securing = true;
  try {
    for (let i = 0; i < 5; i++) {
      const e = engine;
      if (!e || !(await e.settle())) return; // offline: carries on next time
      await e.reencryptAll();
      if (!(await e.settle())) return;
      const left = await api<{ space_below: number; mine_below: number }>(
        `/spaces/${state.spaceId}/rotation`,
      );
      rotationLeft.value = { space: left.space_below, mine: left.mine_below };
      if (!left.space_below && !left.mine_below) {
        rotationLeft.value = null;
        await setRotation(state.spaceId, null);
        return;
      }
    }
  } catch {
    // Carries on at the next start.
  } finally {
    securing = false;
  }
}

/** Whether the partner still needs the current space key, and this person can send it (M3). */
export function partnerNeedsKeyLink(): boolean {
  const info = me.value;
  const state = account.value;
  if (!info || state.status !== 'ready' || !state.partnerJoined) return false;
  const space = info.spaces.find((x) => x.space_id === state.spaceId);
  if (!space || space.rotated_by !== info.user.id) return false;
  if (Date.now() - (space.rotated_at ?? 0) > REKEY_WINDOW_MS) return false;
  const theirs = space.members.find((m) => m.user_id !== info.user.id);
  return (theirs?.key_version ?? 1) < (space.key_version ?? 1);
}

/** A one-time link that gives the partner the current space keys (can be made again, M3). */
export async function keyUpdateLink(): Promise<string> {
  const state = account.value;
  if (state.status !== 'ready' || !ring) throw new Error('Not ready');
  const created = createRekeyInvite({
    space_id: state.spaceId,
    keys: ring.spaceKeys(state.spaceId),
  });
  const res = await api<{ id: string }>('/invites', {
    body: {
      kind: 'rekey',
      space_id: state.spaceId,
      key_version: ring.currentSpaceKey(state.spaceId).version,
      wrapped: {
        nonce: toBase64Url(created.wrapped.nonce),
        ciphertext: toBase64Url(created.wrapped.ciphertext),
      },
    },
  });
  return `${new URL('join/', location.href.split('#')[0]).href}#${formatInviteFragment(res.id, created.secret)}`;
}

/** Tells the server this device holds the current space key, so the link stops being offered (M3). */
async function acknowledgeKeys(
  info: MeResponse,
  spaceId: string,
  floor: Floor,
  state: KeyState,
): Promise<void> {
  if (state !== 'ok' || floor.space < 2 || !ring) return;
  const mine = info.spaces
    .find((x) => x.space_id === spaceId)
    ?.members.find((m) => m.user_id === info.user.id);
  if ((mine?.key_version ?? 1) >= floor.space) return;
  const k = ring.spaceKeys(spaceId).find((x) => x.version === floor.space);
  if (!k) return;
  await api(`/spaces/${spaceId}/keys-ack`, {
    body: { key_version: k.version, kid: keyId('space', spaceId, k.version, k.key) },
  }).catch(() => {});
}

/** Both people compared the new safety code (I3). */
export async function markCompared(): Promise<void> {
  const state = account.value;
  if (state.status !== 'ready' || !ring) return;
  const v = ring.currentSpaceKey(state.spaceId).version;
  comparedVersion.value = v;
  await kvSet(comparedKey(state.spaceId), v);
}

/** A partner invite opened by someone set up in a space of their own, with no partner yet. */
export class JoinInsteadError extends Error {
  constructor() {
    super('That’s an invite to join a space, and you have a space of your own.');
  }
}

/**
 * What leaving this account's space deletes: every live record's id, how
 * many of them are more than its settings, and how many this device can't
 * open (they're deleted too, and counted, so they never block joining for
 * good; review 0007, I10).
 */
async function ownSpaceRecords(): Promise<{ ids: string[]; made: number; unreadable: number }> {
  const ids = (await engine?.liveIds()) ?? [];
  const shown = store.value.entries.filter((e) => !e.rec.deleted);
  const readable = new Set(shown.map((e) => e.id));
  const unreadable = ids.filter((id) => !readable.has(id)).length;
  const made = shown.filter((e) => e.rec.kind !== 'settings').length + unreadable;
  return { ids: [...new Set([...ids, ...readable])], made, unreadable };
}

/** A join with this account in progress, kept on the device until it's settled. */
interface Joining {
  /** The space joined. */
  space: string;
  /** The space left. */
  old: string;
  /** The name to add to the shared settings. */
  name: string;
  /** When it was sent, so another tab doesn't call it off while it's in flight (I12). */
  at?: number;
}

/** A partner invite, opened and checked, waiting for "Join" (ADR 0016). */
export interface JoinOffer {
  fragment: string;
  /** The inviter's name, from inside the invite (not from the server). */
  inviter: string | null;
  /** Things in this account's own space that joining deletes. */
  made: number;
  /** Of those, how many this device can't open. */
  unreadable: number;
  /** The ids of every record shown as deleted with the space (I9). */
  ids: string[];
}
export const joinInsteadOffer = signal<JoinOffer | null>(null);

/**
 * Opens a partner invite for someone alone in a space of their own, to show
 * who it's from and what joining deletes (review 0007, L1). Syncs first so
 * the count includes what's on the server (M2).
 */
/**
 * Joining deletes what's in this account's space, including records this
 * device can't open. Those must only be old ones it never could: with keys
 * changed on another device since, they could be the newest plans (Q2).
 */
const MISSING_KEYS =
  'This device doesn’t have your latest keys, so it can’t show everything in your space yet. Link it from your other device first (Settings → Link a new device), then open the invite again.';

export async function openJoinOffer(fragment: string): Promise<JoinOffer> {
  const state = account.value;
  if (state.status !== 'ready' || !ring) throw new Error('Not ready');
  if (needsNewKeys.value) throw new Error(MISSING_KEYS);
  await syncNow()?.catch(() => {});
  const { inviteId, secret } = parseInviteFragment(fragment);
  const inv = await api<{
    kind: string;
    space_id: string;
    wrapped: { nonce: string; ciphertext: string };
  }>(`/invites/${inviteId}`);
  if (inv.kind !== 'partner') throw new Error('That isn’t an invite to join a space.');
  const payload = openPartnerInvite(secret, inv.space_id, {
    nonce: fromBase64Url(inv.wrapped.nonce),
    ciphertext: fromBase64Url(inv.wrapped.ciphertext),
  });
  const own = await ownSpaceRecords();
  return { fragment, inviter: payload.inviter_name ?? null, ...own };
}

/** "Keep my space": let go of the invite, so it still works for the right person (I8). */
export async function declineJoinOffer(offer: JoinOffer): Promise<void> {
  joinInsteadOffer.value = null;
  const { inviteId } = parseInviteFragment(offer.fragment);
  await api(`/invites/${inviteId}/release`, { body: {} }).catch(() => {});
}

/**
 * Joins a partner's space with this account (ADR 0016). The account, its
 * devices, passkeys and personal key stay; its own space is left, and the
 * server deletes it with what's in it, in the same step as the join, only if
 * nobody else is in it and it holds no more than the person agreed to delete
 * (review 0007, H1 and M2). The new space's keys come from the invite, as for
 * any joiner. A lost answer is settled on the next start from what the server
 * says. Then: a new recovery phrase (the old backup lacks the new keys) and
 * the safety code.
 */
export async function joinWithThisAccount(offer: JoinOffer): Promise<void> {
  const state = account.value;
  if (state.status !== 'ready' || !ring || state.partnerJoined) throw new Error('Not available');
  if (rotation.value) throw new Error('Finish changing your keys first (see the banner).');
  if (needsNewKeys.value) throw new Error(MISSING_KEYS);
  const r = ring;
  const { inviteId, secret } = parseInviteFragment(offer.fragment);
  const inv = await api<{
    kind: string;
    space_id: string;
    wrapped: { nonce: string; ciphertext: string };
  }>(`/invites/${inviteId}`);
  if (inv.kind !== 'partner') throw new Error('That isn’t an invite to join a space.');
  const payload = openPartnerInvite(secret, inv.space_id, {
    nonce: fromBase64Url(inv.wrapped.nonce),
    ciphertext: fromBase64Url(inv.wrapped.ciphertext),
  });
  await syncNow()?.catch(() => {});
  const own = await ownSpaceRecords();
  // Anything the person wasn't shown: ask again rather than delete it.
  const agreed = new Set(offer.ids);
  if (own.ids.some((id) => !agreed.has(id))) {
    joinInsteadOffer.value = { ...offer, ...own };
    throw new Error('Your space has more in it than shown. Check again before joining.');
  }
  const joining: Joining = {
    space: payload.space_id,
    old: state.spaceId,
    name: settings.value.members?.[state.slot]?.name ?? '',
    at: Date.now(),
  };
  for (const k of payload.keys) r.addSpaceKey(payload.space_id, k);
  await saveRing(r);
  await kvSet('joining', joining);
  try {
    await api(`/invites/${inviteId}/accept`, {
      body: { leave: { space_id: state.spaceId, records: own.ids.length, ids: own.ids } },
    });
  } catch (err) {
    // A clear "no" from the server: nothing changed. No answer (offline, a
    // server error): it may have happened, so the next start asks the server.
    if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
      r.removeSpace(payload.space_id);
      await saveRing(r);
      await kvSet('joining', null);
    } else {
      // Settle it as soon as the server can be asked (review 0007, C2).
      const retry = () => void refresh(state.session).catch(() => {});
      window.addEventListener('online', retry, { once: true });
      setTimeout(retry, 15_000);
    }
    throw err;
  }
  setPendingInvite(null);
  joinInsteadOffer.value = null;
  // Settled like any start would: this device moves to the new space.
  pauseEngine();
  await refresh(state.session);
  tellTabs({ type: 'account' });
}

/** Drops synced and unsent records of any space but this one from this device. */
async function dropOtherSpaces(spaceId: string): Promise<void> {
  await withDb(async (d) => {
    const tx = d.transaction(['envelopes', 'outbox'], 'readwrite');
    for await (const c of tx.objectStore('envelopes'))
      if (c.value.space_id !== spaceId) await c.delete();
    for await (const c of tx.objectStore('outbox'))
      if (c.value.envelope.space_id !== spaceId) await c.delete();
    await tx.done;
  });
}

/** This device after a join with this account: the old space's keys and stale bits go. */
async function afterJoin(j: Joining): Promise<void> {
  pauseEngine();
  if (ring) {
    ring.removeSpace(j.old);
    await saveRing(ring);
  }
  // The backup holds the old ring: a new phrase is asked for next.
  phraseStale.value = true;
  await kvSet('phrase-stale', true);
  // The server dropped the passkey unlock copies (they lack the new keys).
  await kvSet('unlocks-made', {});
  unlocksMadeHere.value = {};
  passkeyUnlocks.value = [];
}

export interface KeyLinkOffer {
  kind: 'rekey' | 'device';
  /** The safety code the new space key gives, to compare before using it (M4). */
  code: string | null;
  apply(): Promise<void>;
}

/**
 * A set-up device opens a key update link from the partner, or a device link
 * from one of my own devices. Nothing is used yet (M4, I1): the link's kind
 * is checked before it is claimed, its keys are checked against the server's
 * fingerprints and refused unless this device needs them, and the new safety
 * code is returned to compare before `apply()`.
 */
export async function openKeyLink(fragment: string): Promise<KeyLinkOffer> {
  const state = account.value;
  if (state.status !== 'ready' || !ring) throw new Error('Not ready');
  const { inviteId, secret } = parseInviteFragment(fragment);
  const meta = await api<{ kind: 'partner' | 'device' | 'rekey'; space_id: string | null }>(
    `/invites/${inviteId}/kind`,
  );
  if (meta.kind === 'partner') {
    // Someone who made their own space by mistake (often because the invite
    // was lost on the way through email sign-in) can start over and join.
    if (!state.partnerJoined) throw new JoinInsteadError();
    throw new KeyLinkError(
      'That’s an invite for someone joining a space, and you’re already in one with your partner. Nothing was used.',
    );
  }
  if (meta.kind === 'rekey' && meta.space_id !== state.spaceId)
    throw new KeyLinkError('That link isn’t a key update for this space.');
  const info = await api<MeResponse>('/me');
  me.value = info;
  const space = info.spaces.find((x) => x.space_id === state.spaceId);
  const floor = await learnFloor(state.spaceId, {
    space: space?.key_version ?? 1,
    personal: info.user.personal_key_version ?? 1,
    rotatedRev: space?.rotated_rev ?? 0,
  });
  const kids = { space: space?.kids ?? [], personal: info.user.personal_kids ?? [] };
  const inv = await api<{
    kind: 'partner' | 'device' | 'rekey';
    space_id: string | null;
    wrapped: { nonce: string; ciphertext: string };
  }>(`/invites/${inviteId}`);
  const wrapped = {
    nonce: fromBase64Url(inv.wrapped.nonce),
    ciphertext: fromBase64Url(inv.wrapped.ciphertext),
  };
  const current = ring;
  const before = activeRing(current, state.spaceId, floor, kids).space;
  let taken: ReturnType<typeof takeKeys>;
  if (inv.kind === 'rekey' && inv.space_id === state.spaceId) {
    const payload = openRekeyInvite(secret, state.spaceId, wrapped);
    taken = takeKeys(current, state.spaceId, floor, kids, { space: payload.keys });
  } else if (inv.kind === 'device') {
    const theirs = openDeviceInvite(secret, state.session.user.id, wrapped);
    taken = takeKeys(current, state.spaceId, floor, kids, {
      space: theirs.spaceKeys(state.spaceId),
      personal: theirs.personalKeys(),
    });
  } else {
    throw new KeyLinkError('That link isn’t a key update for this space.');
  }
  const { next, setAside } = taken;
  const k = next.currentSpaceKey(state.spaceId);
  const kind = inv.kind;
  // The fingerprints come from the server, so comparing codes is the check
  // that doesn't depend on it: shown whenever the shared key changes, from
  // the partner or from one of my own devices (re-review N5).
  const changes = kind === 'rekey' || before !== 'ok';
  return {
    kind,
    code: changes ? safetyCode(state.spaceId, k.version, k.key) : null,
    apply: async () => {
      await api(`/invites/${inviteId}/accept`, { body: {} });
      if (setAside.length) await keepAside(state.session.user.id, state.spaceId, setAside);
      await saveRing(next);
      ring = next;
      setPendingInvite(null);
      if (kind === 'rekey') {
        // My backup can't hold the new key until I make a new phrase (M3).
        phraseStale.value = true;
        await kvSet('phrase-stale', true);
      }
      await restartSync(state.session);
    },
  };
}

/**
 * Keys this device held that a link replaced, because the server said they
 * weren't the real ones: kept in their own slot, never used, in case the
 * server lied (re-review N5).
 */
async function keepAside(
  userId: string,
  spaceId: string,
  keys: { scope: 'space' | 'user'; version: number; key: Uint8Array }[],
): Promise<void> {
  const aside = (await loadRing('aside')) ?? new KeyRing(userId);
  for (const k of keys) {
    try {
      if (k.scope === 'space') aside.addSpaceKey(spaceId, k);
      else aside.addPersonalKey(k);
    } catch {
      // Already set aside.
    }
  }
  await saveRing(aside, 'aside');
}

/** The pending link, waiting for the person to compare the code and confirm. */
export const keyLinkOffer = signal<KeyLinkOffer | null>(null);

/* ---------- passkey unlock (ADR 0015, review 0006) ---------- */

export interface PasskeyRow {
  id: string;
  created_at: number;
  aaguid: string | null;
  /** Added after the latest change of keys: only these can unlock (M1). */
  can_unlock: boolean;
  /**
   * Whether its app can give an unlock secret: said when it was added, or
   * found out on this device when it didn't give one. null: not known.
   */
  prf: boolean | null;
}
export interface UnlockRow {
  passkey_id: string;
  created_at: number;
  space_version: number;
  personal_version: number;
}

/** Which passkeys can unlock this account's keys, and which key versions each copy holds. */
export const passkeyUnlocks = signal<UnlockRow[] | null>(null);
/** This account's passkeys. */
export const passkeyList = signal<PasskeyRow[] | null>(null);
/** Copies this device set up (passkey id → the copy's created_at), for "Update" (M1, L4). */
export const unlocksMadeHere = signal<Record<string, number>>({});

/** The key versions in use now, to tell which copies are behind (L4). */
export function currentVersions(): { space: number; personal: number } | null {
  const state = account.value;
  if (state.status !== 'ready' || !ring) return null;
  return {
    space: ring.currentSpaceKey(state.spaceId).version,
    personal: ring.currentPersonalKey().version,
  };
}

/** The PRF request every unlock carries (the same fixed input for every passkey). */
function prfRequest(): AuthenticationExtensionsClientInputs {
  return { prf: { eval: { first: UNLOCK_SALT } } } as AuthenticationExtensionsClientInputs;
}

/**
 * The passkey's unlock secret, taken out of the extension results so it is
 * never sent anywhere (the server must never see it).
 */
function takePrf(results: object | undefined): Uint8Array | null {
  const r = results as
    | { prf?: { results?: { first?: ArrayBuffer | ArrayBufferView } } }
    | undefined;
  const first = r?.prf?.results?.first;
  if (r?.prf) delete r.prf;
  if (!first) return null;
  return first instanceof ArrayBuffer
    ? new Uint8Array(first.slice(0))
    : new Uint8Array(first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength));
}

const NO_PRF =
  'That passkey can’t unlock keys: the app that keeps it doesn’t support it. Try another one, or use your recovery phrase or a device link.';
const NO_PRF_SETUP =
  'That passkey can sign you in, but the app that keeps it can’t unlock keys. Passkeys saved in iCloud Keychain (iOS 18 or later) or Google Password Manager can: add one saved there, then try again.';

/** Passkeys found on this device to give no unlock secret, so they aren't offered again. */
async function markNoUnlock(id: string): Promise<void> {
  const ids = new Set((await kvGet<string[]>('no-unlock')) ?? []);
  ids.add(id);
  await kvSet('no-unlock', [...ids]);
  passkeyList.value = (passkeyList.value ?? []).map((p) =>
    p.id === id ? { ...p, prf: false } : p,
  );
}

/**
 * Welcome back: asks a passkey for its unlock secret. A secret given without
 * face, fingerprint or passcode is refused, whatever the provider says (M2).
 */
async function unlockCeremony(): Promise<{ id: string; prf: Uint8Array }> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      userVerification: 'required',
      timeout: 120_000,
      extensions: prfRequest(),
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('No passkey was chosen.');
  const prf = takePrf(cred.getClientExtensionResults());
  const data = new Uint8Array((cred.response as AuthenticatorAssertionResponse).authenticatorData);
  if (prf && !userVerified(data)) {
    prf.fill(0);
    throw new Error('Confirm with your face, fingerprint or device passcode to unlock.');
  }
  if (!prf) throw new Error(NO_PRF);
  return { id: toBase64Url(new Uint8Array(cred.rawId)), prf };
}

/** Fetches a passkey's sealed copy and opens it on this device. */
async function unlockWith(passkeyId: string, prf: Uint8Array): Promise<void> {
  const state = account.value;
  if (state.status !== 'needs-keys') return;
  const res = await api<{ wrapped: { nonce: string; ciphertext: string } }>(
    `/keys/unlock/${encodeURIComponent(passkeyId)}`,
  );
  let r: KeyRing;
  try {
    r = openUnlock(prf, state.session.user.id, passkeyId, {
      nonce: fromBase64Url(res.wrapped.nonce),
      ciphertext: fromBase64Url(res.wrapped.ciphertext),
    });
  } catch {
    throw new Error(
      'That passkey’s copy of your keys couldn’t be opened. Use a device link or your recovery phrase, then set unlocking up again.',
    );
  }
  await saveRing(r);
  ring = r;
  await refresh(state.session);
  tellTabs({ type: 'account' });
}

/** Welcome back: unlock this device's keys with a passkey instead of a link or the phrase. */
export async function unlockThisDevice(): Promise<void> {
  if (!me.value?.passkey_unlock) throw new Error('Unlocking with a passkey isn’t available.');
  const { id, prf } = await unlockCeremony();
  try {
    await unlockWith(id, prf);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404)
      throw new Error(
        'That passkey isn’t set up to unlock your keys. Use a device link or your recovery phrase.',
      );
    throw err;
  } finally {
    prf.fill(0);
  }
}

/**
 * Lets a passkey unlock this account's keys on a new device. The passkey is
 * confirmed with the server in the same touch, so only a session that just
 * used that very passkey can store a copy for it (L2). Only passkeys added
 * since the latest change of keys are offered (M1). `only` limits the choice
 * to one passkey (updating its copy).
 */
export async function enablePasskeyUnlock(only?: string): Promise<void> {
  const state = account.value;
  if (state.status !== 'ready' || !ring) throw new Error('Not ready yet.');
  const { startAuthentication } = await import('@simplewebauthn/browser');
  const opts = await api<{
    challenge_id: string;
    options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
  }>('/auth/passkey/reauth/options', { body: {} });
  const eligible = new Set(
    (passkeyList.value ?? []).filter((p) => p.can_unlock && p.prf !== false).map((p) => p.id),
  );
  const allow = (opts.options.allowCredentials ?? []).filter(
    (c) => eligible.has(c.id) && (!only || c.id === only),
  );
  if (!allow.length)
    throw new Error(
      (passkeyList.value ?? []).some((p) => p.can_unlock)
        ? NO_PRF_SETUP
        : 'None of your passkeys can unlock: they were added before you last changed your keys. Add a new one first.',
    );
  const response = await startAuthentication({
    optionsJSON: {
      ...opts.options,
      allowCredentials: allow,
      userVerification: 'required',
      extensions: { ...opts.options.extensions, ...prfRequest() },
    },
  });
  const prf = takePrf(response.clientExtensionResults);
  try {
    if (!prf) {
      await markNoUnlock(response.id);
      throw new Error(NO_PRF_SETUP);
    }
    if (!userVerified(fromBase64Url(response.response.authenticatorData)))
      throw new Error('Confirm with your face, fingerprint or device passcode.');
    // The server checks the confirmation (with user verification), and
    // remembers this session used this passkey.
    await api('/auth/passkey/reauth/verify', {
      body: { challenge_id: opts.challenge_id, response },
    });
    const sealed = sealUnlock(prf, ring, response.id);
    const versions = currentVersions();
    await api(`/keys/unlock/${encodeURIComponent(response.id)}`, {
      method: 'PUT',
      body: {
        space_version: versions?.space ?? 1,
        personal_version: versions?.personal ?? 1,
        wrapped: { nonce: toBase64Url(sealed.nonce), ciphertext: toBase64Url(sealed.ciphertext) },
      },
    });
  } finally {
    prf?.fill(0);
  }
  if (me.value) me.value = { ...me.value, signed_in_at: Date.now() };
  await loadPasskeys();
  const made = passkeyUnlocks.value?.find((u) => u.passkey_id === response.id);
  if (made) {
    const next = { ...unlocksMadeHere.value, [response.id]: made.created_at };
    unlocksMadeHere.value = next;
    await kvSet('unlocks-made', next);
  }
}

export async function disablePasskeyUnlock(passkeyId: string): Promise<void> {
  await api(`/keys/unlock/${encodeURIComponent(passkeyId)}`, { method: 'DELETE' });
  await loadPasskeys();
}

export async function removePasskey(passkeyId: string): Promise<void> {
  await api(`/auth/passkeys/${encodeURIComponent(passkeyId)}`, { method: 'DELETE' });
  if (me.value) me.value = { ...me.value, passkeys: Math.max(0, me.value.passkeys - 1) };
  await loadPasskeys();
}

/** Passkeys, and (when unlocking is available) the copies and their key versions. */
export async function loadPasskeys(): Promise<void> {
  const list = await api<{ passkeys: PasskeyRow[] }>('/auth/passkeys');
  const noUnlock = new Set((await kvGet<string[]>('no-unlock')) ?? []);
  passkeyList.value = list.passkeys.map((p) =>
    noUnlock.has(p.id) ? { ...p, prf: false } : { ...p, prf: p.prf ?? null },
  );
  unlocksMadeHere.value = (await kvGet<Record<string, number>>('unlocks-made')) ?? {};
  passkeyUnlocks.value = me.value?.passkey_unlock
    ? (await api<{ unlocks: UnlockRow[] }>('/keys/unlocks')).unlocks
    : [];
}

/** Checks whether the partner has joined (polled while showing the invite). */
export async function checkPartner(): Promise<boolean> {
  const state = account.value;
  if (state.status !== 'ready') return false;
  await refresh(state.session);
  const now = account.value;
  return now.status === 'ready' && now.partnerJoined;
}

/** The safety code for the current space key, or null. */
export function currentSafetyCode(): string | null {
  const state = account.value;
  if (state.status !== 'ready' || !ring) return null;
  const k = ring.currentSpaceKey(state.spaceId);
  return safetyCode(state.spaceId, k.version, k.key);
}
