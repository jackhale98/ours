// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reminder lists (ADR 0018). Both people's devices keep one another's
 * reminders for shared plans up to date on the server, so two things are
 * needed besides the sealed notifications themselves:
 *
 * - a tag per reminder: a keyed hash of what it says and when, the same on
 *   every device that holds the key. The server compares tags to tell which
 *   reminders are new and which are gone, and learns nothing else from them;
 * - the recipient's clock (time zone, 12 or 24 hours), sealed with the space
 *   key, so the partner's device can word a reminder as theirs would.
 */
import { hmac } from '@noble/hashes/hmac.js';
import * as v from 'valibot';
import { buildAad } from './aad';
import { open, type Sealed, seal } from './aead';
import { CryptoError, fromUtf8, toBase64Url, utf8 } from './bytes';
import { deriveKey, LABELS, sha256 } from './kdf';
import { assertVersion } from './keys';

/** Tags for one person's reminders in one space, under one key: 22 base64url characters. */
export function reminderTagger(
  key: Uint8Array,
  spaceId: string,
  recipient: string,
): (fields: readonly (string | number)[]) => string {
  const tagKey = deriveKey(key, LABELS.reminders);
  return (fields) =>
    toBase64Url(
      hmac(sha256, tagKey, buildAad([LABELS.reminders, spaceId, recipient, ...fields])).slice(
        0,
        16,
      ),
    );
}

export const ReminderClock = v.strictObject({
  tz: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  /** 12-hour clock ("7 PM"), not 24 ("19:00"). */
  h12: v.boolean(),
});
export type ReminderClock = v.InferOutput<typeof ReminderClock>;

const clockAad = (spaceId: string, owner: string, keyVersion: number) => {
  assertVersion(keyVersion);
  return buildAad([LABELS.reminders, spaceId, keyVersion, 'clock', owner]);
};

export function sealReminderClock(
  spaceKey: Uint8Array,
  to: { space_id: string; owner: string },
  keyVersion: number,
  clock: ReminderClock,
): Sealed {
  return seal(
    spaceKey,
    utf8(JSON.stringify(v.parse(ReminderClock, clock))),
    clockAad(to.space_id, to.owner, keyVersion),
  );
}

/** Throws CryptoError if it isn't authentic, or isn't this person's. */
export function openReminderClock(
  spaceKey: Uint8Array,
  to: { space_id: string; owner: string },
  keyVersion: number,
  sealed: Sealed,
): ReminderClock {
  const bytes = open(
    spaceKey,
    sealed.nonce,
    sealed.ciphertext,
    clockAad(to.space_id, to.owner, keyVersion),
  );
  try {
    return v.parse(ReminderClock, JSON.parse(fromUtf8(bytes)));
  } catch {
    throw new CryptoError('format', 'Malformed reminder clock');
  }
}
