-- SPDX-License-Identifier: AGPL-3.0-or-later
-- reminders.expires_at: when a notification held for quiet hours stops being
--   worth delivering, as its sender asked. NULL for reminders, and for rows
--   held before this migration (a day after they were made).
ALTER TABLE reminders ADD COLUMN expires_at INTEGER;

-- A push that lost a race over 99 or more records could leave a space's
-- storage count too high (it's fixed in routes/sync.ts): recount them all.
UPDATE spaces SET bytes = (
  SELECT COALESCE(SUM(length(ciphertext) + length(nonce) + 256), 0) FROM records WHERE records.space_id = spaces.id
);
