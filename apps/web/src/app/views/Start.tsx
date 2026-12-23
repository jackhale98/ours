// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Onboarding: sign in or up, name, create or join a space, recovery phrase,
 * invite the partner and compare safety codes; or restore keys on a new device.
 */
import {
  checkConfirmation,
  generateRecoveryPhrase,
  normalizePhrase,
  pickConfirmationIndices,
} from '@ours/core/crypto/recovery';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError } from '../../account/api';
import {
  acceptDeviceLink,
  acceptInvite,
  account,
  addPasskey,
  checkPartner,
  createSpace,
  currentSafetyCode,
  deleteAccount,
  endedSession,
  forgetEnded,
  invitePartner,
  me,
  pendingInvite,
  restoreFromPhrase,
  retryRestore,
  type Setup,
  SignedInButNotLoaded,
  saveBackup,
  saveSetup,
  setPendingInvite,
  setup,
  signInErrorText,
  signInLink,
  signInWithLink,
  signInWithPasskey,
  signOut,
  startEmail,
  startingName,
  syncNow,
  unlockThisDevice,
  verifyCode,
  verifyEmail,
} from '../../account/session';
import { mountTurnstile, turnstileEnabled } from '../../account/turnstile';
import { HAS_API } from '../../config';
import { nameOf, partner, settings } from '../model';
import { type PastedLink, PasteLink } from '../pastelink';
import { PhraseWords } from '../phrase';
import { ScanLink } from '../scan';
import { copyLink, Icon, TapAgain, toast } from '../ui';

const errorText = (err: unknown) =>
  err instanceof SignedInButNotLoaded
    ? signInErrorText(err)
    : err instanceof ApiError
      ? err.message
      : err instanceof Error && err.name === 'NotAllowedError'
        ? 'Cancelled.'
        : 'Something went wrong. Try again.';

function Busy({ busy, children }: { busy: boolean; children: preact.ComponentChildren }) {
  return <span aria-live="polite">{busy ? 'Working…' : children}</span>;
}

/* ---------- sign in / up ---------- */

/** Why a link might need pasting: said once, the same everywhere. */
const PASTE_HINT =
  'On an iPhone or iPad with Ours on the Home Screen, links open in Safari instead. Press and hold the link, choose Copy, then paste it here.';

/**
 * A sign-in link that was opened: one tap to use it. Opening the page alone
 * never does, so a link preview or an email link checker can't use it up.
 */
function ConfirmSignIn() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <section class="card">
      <h2 class="h3">Sign in on this device</h2>
      <p class="d">Your sign-in link is ready. It works once.</p>
      {error && (
        <p class="d" role="alert">
          {error}
        </p>
      )}
      <div class="btnrow">
        <button
          type="button"
          class="btn primary"
          data-autofocus
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await signInWithLink();
            } catch (err) {
              const text = signInErrorText(err);
              // Still usable (offline, say): stay here to try again.
              if (signInLink.value) setError(text);
              else toast(text);
            } finally {
              setBusy(false);
            }
          }}
        >
          <Busy busy={busy}>Sign in</Busy>
        </button>
        <button
          type="button"
          class="btn ghost"
          disabled={busy}
          onClick={() => (signInLink.value = null)}
        >
          Not now
        </button>
      </div>
    </section>
  );
}

/**
 * The address a code was sent to, for 15 minutes, in this tab only (another
 * person on a shared computer never sees it): the code box is still there
 * after a reload or the app being reopened. Cleared on sign-in.
 */
const WAITING_KEY = 'ours.signin-waiting';
function waitingAddress(): string | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(WAITING_KEY) ?? 'null') as {
      email: string;
      at: number;
    } | null;
    return kept && Date.now() - kept.at < 15 * 60_000 ? kept.email : null;
  } catch {
    return null;
  }
}
function keepWaitingAddress(email: string | null): void {
  try {
    if (email) sessionStorage.setItem(WAITING_KEY, JSON.stringify({ email, at: Date.now() }));
    else sessionStorage.removeItem(WAITING_KEY);
  } catch {
    // Private browsing: the box just won't survive the app closing.
  }
}

/** The six-digit code from the email: works whichever app or browser opened the email. */
function CodeForm({ email }: { email: string }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = /^\d{6}$/.test(code);
  return (
    <form
      class="stack gap"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!ready || busy) return;
        setBusy(true);
        try {
          await verifyCode(email, code);
          keepWaitingAddress(null);
        } catch (err) {
          toast(signInErrorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div class="field">
        <label for="signin-code">Code from the email</label>
        <input
          id="signin-code"
          class="txt code"
          type="text"
          inputMode="numeric"
          autocomplete="one-time-code"
          pattern="[0-9]*"
          data-autofocus
          value={code}
          onInput={(e) => {
            // Digits only, so a pasted "Code: 123 456" works too.
            const clean = e.currentTarget.value.replace(/\D/g, '').slice(0, 6);
            e.currentTarget.value = clean;
            setCode(clean);
          }}
        />
      </div>
      <button class="btn primary" type="submit" disabled={!ready || busy}>
        <Busy busy={busy}>Sign in</Busy>
      </button>
    </form>
  );
}

/** Why this device is signed out, when nobody signed out on it, and what's left here. */
function SessionEnded() {
  const ended = endedSession.value;
  if (!ended) return null;
  const n = ended.unsent;
  return (
    <section class="card" aria-labelledby="ended-h">
      <h2 class="h3" id="ended-h">
        You were signed out on this device
      </h2>
      <p class="d">
        It was removed from another device, or not used for a long time. Your plans and keys were
        taken off it. Everything that had synced is safe in your account.
      </p>
      {n > 0 && (
        <>
          <p class="d">
            {n === 1 ? 'One change was' : `${n} changes were`} never sent.{' '}
            {n === 1 ? 'It’s' : 'They’re'} still here, encrypted. Sign in and get your keys back,
            and {n === 1 ? 'it' : 'they'}’ll be sent.
          </p>
          <TapAgain
            class="linkbtn"
            again={n === 1 ? 'Tap again to delete it' : 'Tap again to delete them'}
            onConfirm={() => void forgetEnded().then(() => toast('Deleted from this device.'))}
          >
            {n === 1 ? 'Delete the unsent change' : 'Delete the unsent changes'}
          </TapAgain>
        </>
      )}
    </section>
  );
}

function SignIn() {
  const [, setInviteAdded] = useState(0);
  const useLink = async (link: PastedLink) => {
    if (link.kind === 'signin') {
      try {
        await verifyEmail(link.token);
      } catch (err) {
        toast(signInErrorText(err));
      }
      return;
    }
    setPendingInvite(link.fragment);
    setInviteAdded((n) => n + 1);
    toast('Invite added. Now sign in with your email.');
  };
  const waiting = waitingAddress();
  const [email, setEmail] = useState(waiting ?? '');
  const [terms, setTerms] = useState(false);
  const [sent, setSent] = useState(!!waiting);
  const [busy, setBusy] = useState(false);
  const [bot, setBot] = useState<string | null>(null);
  const botEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!turnstileEnabled || sent || !botEl.current) return;
    let remove: (() => void) | undefined;
    let gone = false;
    void mountTurnstile(botEl.current, setBot)
      .then((r) => {
        if (gone) r();
        else remove = r;
      })
      .catch((err: Error) => toast(err.message));
    return () => {
      gone = true;
      remove?.();
    };
  }, [sent]);
  const joining = !!pendingInvite();
  const legal = new URL('legal/', location.href.split('#')[0]).href;
  if (sent) {
    return (
      <section class="card">
        <h2 class="h3">Check your email</h2>
        <p class="d">
          We sent a code to <b class="ink">{email}</b>. Type it here, or open the link in the email
          on this device. Both work once and expire in 15 minutes.
        </p>
        <CodeForm email={email} />
        <PasteLink
          label="Paste the sign-in link"
          hint={PASTE_HINT}
          accept={['signin']}
          onLink={useLink}
        />
        <button
          type="button"
          class="linkbtn"
          onClick={() => {
            keepWaitingAddress(null);
            setSent(false);
          }}
        >
          Use a different address
        </button>
      </section>
    );
  }
  return (
    <>
      <SessionEnded />
      <section class="card">
        <h2 class="h3">{joining ? 'Join your partner' : 'Sign in or create an account'}</h2>
        <form
          class="stack gap"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              if (turnstileEnabled && !bot) {
                toast('One moment: checking you’re not a bot.');
                return;
              }
              await startEmail(email.trim(), terms, bot ?? undefined);
              keepWaitingAddress(email.trim());
              setSent(true);
            } catch (err) {
              toast(errorText(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <div class="field">
            <label for="si-email">Email</label>
            <input
              id="si-email"
              class="txt"
              type="email"
              autocomplete="email"
              required
              value={email}
              onInput={(e) => setEmail(e.currentTarget.value)}
            />
          </div>
          <label class="chkline">
            <input
              type="checkbox"
              checked={terms}
              onChange={(e) => setTerms(e.currentTarget.checked)}
            />
            <span>
              New here? I’m 16 or older and accept the <a href={`${legal}terms/`}>terms</a> and{' '}
              <a href={`${legal}privacy/`}>privacy policy</a>.
            </span>
          </label>
          <p class="d small">
            We email you a one-time link. Your address is the one thing about you we can read;
            everything you plan is encrypted before it leaves your device.
          </p>
          {turnstileEnabled && <div ref={botEl} />}
          <button class="btn primary big" type="submit" disabled={busy}>
            <Busy busy={busy}>Email me a link</Busy>
          </button>
        </form>
      </section>
      {'PublicKeyCredential' in window && (
        <button
          type="button"
          class="btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await signInWithPasskey();
            } catch (err) {
              toast(errorText(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          Sign in with a passkey
        </button>
      )}
      <PasteLink
        label={joining ? 'Paste a different link' : 'Have a link from Ours? Paste it'}
        hint={PASTE_HINT}
        accept={['signin', 'join']}
        onLink={useLink}
      />
    </>
  );
}

/* ---------- recovery phrase ---------- */

function Recovery({ onDone }: { onDone: () => void }) {
  const [words] = useState(() => generateRecoveryPhrase());
  const [step, setStep] = useState<'show' | 'confirm'>('show');
  const [ask] = useState(() => pickConfirmationIndices(2));
  const [answers, setAnswers] = useState<string[]>(['', '']);
  const [busy, setBusy] = useState(false);
  if (step === 'show') {
    return (
      <section class="card">
        <h2 class="h3">Save your recovery phrase</h2>
        <p class="d">
          These 12 words are the only way back to your private plans and lists if you lose all your
          devices. We don’t keep them, so we can’t show them again. Write them on paper or save them
          in a password manager, and keep them somewhere safe.
        </p>
        <PhraseWords words={words} label="Recovery phrase" />
        <p class="note">
          <Icon name="lock" size={15} />
          <span>
            Lose your devices and these words, and nobody, including us, can recover your data.
          </span>
        </p>
        <button type="button" class="btn primary big" onClick={() => setStep('confirm')}>
          I’ve saved them
        </button>
      </section>
    );
  }
  return (
    <section class="card">
      <h2 class="h3">Check two words</h2>
      <form
        class="stack gap"
        onSubmit={async (e) => {
          e.preventDefault();
          const ok = checkConfirmation(
            words,
            ask.map((index, i) => ({ index, word: answers[i] ?? '' })),
          );
          if (!ok) {
            toast('Those don’t match. Check your copy and try again.');
            return;
          }
          setBusy(true);
          try {
            await saveBackup(words);
            onDone();
          } catch (err) {
            toast(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {ask.map((index, i) => (
          <div class="field" key={index}>
            <label for={`rc-${index}`}>Word {index + 1}</label>
            <input
              id={`rc-${index}`}
              class="txt"
              type="text"
              autocomplete="off"
              autocapitalize="none"
              spellcheck={false}
              value={answers[i]}
              onInput={(e) => {
                const next = [...answers];
                next[i] = e.currentTarget.value;
                setAnswers(next);
              }}
            />
          </div>
        ))}
        <button class="btn primary big" type="submit" disabled={busy}>
          <Busy busy={busy}>Confirm</Busy>
        </button>
        <button type="button" class="linkbtn" onClick={() => setStep('show')}>
          Show the words again
        </button>
      </form>
    </section>
  );
}

/* ---------- invite + safety code ---------- */

function SafetyCode() {
  const code = currentSafetyCode();
  // Their name arrives with the shared settings, a moment after joining.
  const named = !!settings.value.members?.[partner.value];
  const who = named ? nameOf(partner.value) : 'your partner';
  useEffect(() => {
    if (named) return;
    void syncNow();
    const t = setInterval(() => void syncNow(), 3000);
    return () => clearInterval(t);
  }, [named]);
  return (
    <section class="card">
      <h2 class="h3">Compare your safety code</h2>
      <p class="fp">
        <span class="code big">{code}</span>
      </p>
      <p class="d">
        Look at {who}’s phone. If you both see the same numbers, nobody tampered with your invite.
        If they differ, don’t use this space: make a new invite in person.
      </p>
    </section>
  );
}

function Invite({ onDone }: { onDone: () => void }) {
  const [link, setLink] = useState<string | null>(null);
  const [joined, setJoined] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const make = () => {
    setFailed(null);
    invitePartner()
      .then(setLink)
      .catch((err) => setFailed(errorText(err)));
  };
  useEffect(make, []);
  useEffect(() => {
    if (joined) return;
    const t = setInterval(async () => {
      if (await checkPartner().catch(() => false)) setJoined(true);
    }, 5000);
    return () => clearInterval(t);
  }, [joined]);
  if (joined) {
    return (
      <>
        <SafetyCode />
        <button type="button" class="btn primary big" onClick={onDone}>
          Done
        </button>
      </>
    );
  }
  return (
    <section class="card">
      <h2 class="h3">Invite your partner</h2>
      <p class="d">
        Send this link however you like, or open it on their phone. It works once, for 24 hours.
        Anyone with the link can join, so send it only to them.
      </p>
      {link ? (
        <div class="url">
          <code>{link}</code>
          <button
            type="button"
            class="btn sm"
            onClick={async () => {
              const nav: { share?: (d: ShareData) => Promise<void> } = navigator;
              if (nav.share)
                await nav.share({ title: 'Join me on Ours', url: link }).catch(() => {});
              else await copyLink(link);
            }}
          >
            {'share' in navigator ? 'Share' : 'Copy'}
          </button>
        </div>
      ) : failed ? (
        <>
          <p class="formerr" role="alert">
            Couldn’t make a link. {failed}
          </p>
          <button type="button" class="btn" onClick={make}>
            Try again
          </button>
        </>
      ) : (
        <p class="d">Making a link…</p>
      )}
      {link && (
        <p class="d small" aria-live="polite">
          Waiting for them to join. When they do, you’ll both see a safety code to compare.
        </p>
      )}
      <button type="button" class="linkbtn" onClick={onDone}>
        Do this later
      </button>
    </section>
  );
}

/* ---------- name + create / join ---------- */

/** Signed in with the wrong address: the way back. */
function OtherAccount() {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      class="linkbtn"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void signOut();
      }}
    >
      {busy ? 'Signing out…' : 'Use a different account'}
    </button>
  );
}

function Profile() {
  const [, setInviteAdded] = useState(0);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // Tried before, and the answer never came: carry on with the same name.
    void startingName().then((n) => n && setName((typed) => typed || n));
  }, []);
  const joining = !!pendingInvite();
  const acct = account.value;
  const signedInAs = 'session' in acct ? acct.session.user.email : null;
  return (
    <section class="card">
      <h2 class="h3">{joining ? 'Join the space' : 'Set up your space'}</h2>
      {signedInAs && (
        <p class="d">
          Signed in as <b class="ink">{signedInAs}</b>.
        </p>
      )}
      <form
        class="stack gap"
        onSubmit={async (e) => {
          e.preventDefault();
          const n = name.trim();
          if (!n) return;
          setBusy(true);
          setError(null);
          try {
            if (joining) await acceptInvite(n);
            else await createSpace(n);
          } catch (err) {
            setError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <div class="field">
          <label for="pf-name">Your first name</label>
          <input
            id="pf-name"
            class="txt"
            type="text"
            maxLength={40}
            autocomplete="given-name"
            required
            value={name}
            onInput={(e) => setName(e.currentTarget.value)}
          />
        </div>
        <p class="d small">Shown to your partner. It’s encrypted like everything else.</p>
        {error && (
          <p class="formerr" role="alert">
            {error}
          </p>
        )}
        <button class="btn primary big" type="submit" disabled={busy}>
          <Busy busy={busy}>{joining ? 'Join' : 'Create our space'}</Busy>
        </button>
      </form>
      <PasteLink
        label={
          joining ? 'Use a different invite link' : 'Joining your partner? Paste their invite link'
        }
        hint={joining ? `An invite works once, for 24 hours. ${PASTE_HINT}` : PASTE_HINT}
        accept={['join']}
        onLink={(link) => {
          if (link.kind !== 'join') return;
          setPendingInvite(link.fragment);
          setError(null);
          setInviteAdded((n) => n + 1);
        }}
      />
      {joining && (
        <button
          type="button"
          class="linkbtn"
          disabled={busy}
          onClick={() => {
            setPendingInvite(null);
            setError(null);
            setInviteAdded((n) => n + 1);
          }}
        >
          Start our own space instead
        </button>
      )}
      <OtherAccount />
    </section>
  );
}

function RestoreKeys() {
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState(false);
  const link = pendingInvite();
  // Offered when the account has a passkey (it may or may not be set up to unlock).
  const canUnlock =
    !!me.value?.passkey_unlock && (me.value?.passkeys ?? 0) > 0 && 'credentials' in navigator;
  return (
    <section class="card">
      <h2 class="h3">Welcome back</h2>
      <p class="d">
        This device doesn’t have your keys yet.
        {canUnlock ? ' Unlock them with your passkey, ' : ' '}
        Scan the code or open the link from another of your devices (Settings → Link a new device),
        or enter your recovery phrase.
      </p>
      {canUnlock && (
        <button
          type="button"
          class="btn primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await unlockThisDevice();
            } catch (err) {
              toast(err instanceof Error ? err.message : 'That passkey couldn’t unlock your keys.');
            } finally {
              setBusy(false);
            }
          }}
        >
          Unlock with a passkey
        </button>
      )}
      {link && (
        <button
          type="button"
          class="btn primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await acceptDeviceLink(link);
            } catch (err) {
              toast(errorText(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          Use the device link
        </button>
      )}
      <ScanLink
        label="Scan a code"
        accept={['join']}
        onLink={async (link) => {
          if (link.kind !== 'join') return;
          try {
            await acceptDeviceLink(link.fragment);
          } catch (err) {
            toast(errorText(err));
          }
        }}
      />
      <PasteLink
        label="Paste a device link"
        hint={`Make one on a device that's already set up: Settings → Link a new device. ${PASTE_HINT}`}
        accept={['join']}
        onLink={async (link) => {
          if (link.kind !== 'join') return;
          try {
            await acceptDeviceLink(link.fragment);
          } catch (err) {
            toast(errorText(err));
          }
        }}
      />
      <form
        class="stack gap"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const words = normalizePhrase(phrase);
            if (words.some((w) => w === null) || words.length !== 12) {
              toast('That doesn’t look like a 12-word phrase.');
              return;
            }
            await restoreFromPhrase(words as string[]);
          } catch (err) {
            toast(err instanceof ApiError ? err.message : 'That phrase didn’t unlock your backup.');
          } finally {
            setBusy(false);
          }
        }}
      >
        <div class="field">
          <label for="rs-phrase">Recovery phrase</label>
          <textarea
            id="rs-phrase"
            class="txt"
            autocomplete="off"
            autocapitalize="none"
            spellcheck={false}
            value={phrase}
            onInput={(e) => setPhrase(e.currentTarget.value)}
          />
        </div>
        <button class="btn primary big" type="submit" disabled={busy}>
          <Busy busy={busy}>Unlock</Busy>
        </button>
      </form>
      <details>
        <summary>Can’t get your keys back?</summary>
        <div class="stack gap">
          <p class="d">
            Without another device or your phrase, nobody can open what you kept private, including
            us.{' '}
            {(me.value?.spaces[0]?.members.length ?? 0) > 1
              ? 'Your partner still has everything you shared. To start over, delete this account, sign up again, and ask them for a new invite.'
              : 'To start over, delete this account and sign up again.'}
          </p>
          <div class="btnrow">
            <TapAgain
              class="btn sm danger"
              disabled={busy}
              again="Tap again: delete the account"
              onConfirm={() => {
                setBusy(true);
                void deleteAccount().catch((err) => {
                  setBusy(false);
                  toast(errorText(err));
                });
              }}
            >
              Delete this account
            </TapAgain>
          </div>
        </div>
      </details>
      <OtherAccount />
    </section>
  );
}

/* ---------- the flow ---------- */

/** Signed in, but the account couldn't be loaded. */
function NotLoaded() {
  return (
    <section class="card">
      <h2 class="h3">Your account didn’t load</h2>
      <p class="d">
        Ours couldn’t be reached. Check your connection. It tries again when you’re back online.
      </p>
      <button type="button" class="btn primary" onClick={() => void retryRestore()}>
        Try again
      </button>
    </section>
  );
}

export function StartView({ onFinished }: { onFinished: () => void }) {
  const state = account.value;
  // Kept on the device, so a reload carries on at the same step.
  const at = state.status === 'ready' ? setup.value : null;
  const step = at?.step;
  const next = (to: Setup['step']) => {
    if (at) void saveSetup({ ...at, step: to });
  };

  let body: preact.ComponentChildren;
  if (!HAS_API) {
    body = (
      <section class="card">
        <h2 class="h3">Accounts aren’t switched on here yet</h2>
        <p class="d">
          This site is running the demo only. Try it with sample data in the meantime.
        </p>
        <a class="btn primary" href="#demo">
          Try the demo
        </a>
      </section>
    );
  } else if (step === 'recovery') {
    body = (
      <Recovery
        onDone={() => {
          if (at?.only) {
            toast('Recovery phrase saved.');
            onFinished();
          } else next(at?.joined ? 'joined' : 'invite');
        }}
      />
    );
  } else if (step === 'invite') {
    body = <Invite onDone={() => next('passkey')} />;
  } else if (step === 'joined') {
    body = (
      <>
        <SafetyCode />
        <button type="button" class="btn primary big" onClick={() => next('passkey')}>
          Done
        </button>
      </>
    );
  } else if (step === 'passkey') {
    body = (
      <section class="card">
        <h2 class="h3">Sign in faster next time</h2>
        <p class="d">
          Add a passkey to sign in with your fingerprint, face or screen lock instead of an email
          link.
        </p>
        <div class="btnrow">
          <button
            type="button"
            class="btn primary"
            onClick={async () => {
              try {
                await addPasskey();
                toast('Passkey added.');
                onFinished();
              } catch (err) {
                toast(errorText(err));
              }
            }}
          >
            Add a passkey
          </button>
          <button type="button" class="btn ghost" onClick={onFinished}>
            Not now
          </button>
        </div>
      </section>
    );
  } else if (signInLink.value && state.status === 'none') {
    body = <ConfirmSignIn />;
  } else if (state.status === 'loading') {
    body = state.failed ? <NotLoaded /> : <p class="nothing">Loading your account…</p>;
  } else if (state.status === 'none') {
    body = <SignIn />;
  } else if (state.status === 'needs-profile') {
    body = <Profile />;
  } else if (state.status === 'needs-keys') {
    body = <RestoreKeys />;
  } else {
    body = (
      <section class="card">
        <h2 class="h3">You’re all set</h2>
        <button type="button" class="btn primary" onClick={onFinished}>
          Go to this week
        </button>
      </section>
    );
  }

  return (
    <>
      <header class="vhead">
        <div>
          <p class="eyebrow">Ours</p>
          <h1>{step === 'recovery' ? 'Keep it safe' : 'Get started'}</h1>
        </div>
      </header>
      <div class="cards">{body}</div>
    </>
  );
}
