-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Reminders people can rely on (ADR 0018).
--
-- list: 'private' (from the person's own records; only their devices write
--   it) or 'shared' (from records both can read; either person's devices do).
-- uid: a keyed hash made on the device, so an upload adds what's new, removes
--   what's gone and leaves the rest alone. NULL for held notifications and
--   for lists from older versions of the app.
-- sent_to: the devices that have it already, so one that couldn't be reached
--   is tried again without repeating it on the others.
-- next_at: not before this time (after a failed try).
-- done_at: sent. Kept a while without its text, so a late upload can't bring
--   it back.
ALTER TABLE reminders ADD COLUMN list TEXT NOT NULL DEFAULT 'private' CHECK (list IN ('private', 'shared'));
ALTER TABLE reminders ADD COLUMN uid TEXT;
ALTER TABLE reminders ADD COLUMN sent_to TEXT NOT NULL DEFAULT '';
ALTER TABLE reminders ADD COLUMN next_at INTEGER;
ALTER TABLE reminders ADD COLUMN done_at INTEGER;
CREATE UNIQUE INDEX reminders_uid ON reminders(target_user_id, space_id, uid) WHERE uid IS NOT NULL;
DROP INDEX reminders_due;
CREATE INDEX reminders_due ON reminders(fire_at) WHERE done_at IS NULL;

-- What each person's lists hold, so a device can tell without uploading them.
-- A row for 'private' also says the person's app knows about lists: until
-- then the partner's devices leave theirs alone.
CREATE TABLE reminder_lists (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  target_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  list TEXT NOT NULL CHECK (list IN ('private', 'shared')),
  digest TEXT NOT NULL,
  -- Whoever uploaded it: their reminders go with their account, so this does too.
  uploader_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- On 'private': the person's clock (time zone, 12 or 24 hours), sealed with
  -- the space key for their partner's devices. nonce || ciphertext.
  clock BLOB,
  clock_key_version INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, target_user_id, list)
);

-- When a scheduled job last finished, to notice when it stops.
CREATE TABLE job_runs (
  name TEXT PRIMARY KEY,
  ran_at INTEGER NOT NULL
);
