// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Notifications (phase 5, ADR 0010).
 *
 * - A device subscribes with its browser push address; one per device.
 * - A device asks the server to notify the partner (or the user's own other
 *   devices) with a payload it sealed with the space key. If the target is in
 *   quiet hours the payload is held until they end.
 * - Devices keep each person's upcoming reminders here (ADR 0018), sealed the
 *   same way; the cron sends each at its time. Reminders for shared plans are
 *   kept up to date by either person's devices.
 *
 * The server learns who notifies whom and when, and reminder times. It never
 * learns the text.
 */
import { type Context, Hono } from 'hono';
import * as v from 'valibot';
import { type AppEnv, requireAuth } from '../auth/session';
import { type Env, num } from '../env';
import { fromB64Url, newId, toB64Url } from '../lib/crypto';
import { body, HttpError } from '../lib/http';
import { requireMember } from '../lib/members';
import { isQuotaAbort } from '../lib/quota';
import { rateLimit } from '../lib/ratelimit';
import {
  deliver,
  MAX_PAYLOAD_BYTES,
  quietUntil,
  remindersRunning,
  sendRow,
  vapidKeys,
} from '../push/send';
import { isPushEndpoint } from '../push/vapid';

/** Upcoming reminders in one list. */
export const MAX_REMINDERS = 300;
/** Devices plan 60 days ahead, counted from the start of the day. */
const HORIZON_MS = 62 * 86_400_000;
/** The longest a notification may stay good (as core's MAX_LIFETIME_MS). */
const MAX_LIFETIME_MS = 7 * 86_400_000;
/** A reminder whose time passed on its way here still goes out. */
const JUST_PASSED_MS = 2 * 60_000;
/** From versions of the app before lists. */
const OLD_MAX_REMINDERS = 64;
/** Held notifications per sender and target during quiet hours. */
const MAX_DEFERRED_PER_TARGET = 20;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;

const B64 = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]+$/));
const Id = v.pipe(v.string(), v.minLength(1), v.maxLength(64));
const KeyVersion = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1_000_000));
const SealedPayload = v.strictObject({
  nonce: v.pipe(B64, v.length(32)),
  ciphertext: v.pipe(B64, v.maxLength(Math.ceil(((MAX_PAYLOAD_BYTES - NONCE_BYTES) * 4) / 3))),
});

function pack(p: v.InferOutput<typeof SealedPayload>): Uint8Array {
  let nonce: Uint8Array;
  let ct: Uint8Array;
  try {
    nonce = fromB64Url(p.nonce);
    ct = fromB64Url(p.ciphertext);
  } catch {
    throw new HttpError(422, 'invalid', 'Malformed payload');
  }
  if (nonce.length !== NONCE_BYTES || ct.length < TAG_BYTES)
    throw new HttpError(422, 'invalid', 'Malformed payload');
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce);
  out.set(ct, nonce.length);
  return out;
}

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Only payloads under the current key version are accepted: older ones are
 * decrypt-only after a rotation (ADR 0013), and a newer one isn't real until
 * a rotation makes it current (review 0005, H1).
 */
async function requireCurrentKey(
  env: Env,
  scope: 'space' | 'user',
  id: string,
  version: number,
): Promise<void> {
  const row = await env.DB.prepare(
    scope === 'space'
      ? 'SELECT key_version AS v FROM spaces WHERE id = ?'
      : 'SELECT personal_key_version AS v FROM users WHERE id = ?',
  )
    .bind(id)
    .first<{ v: number }>();
  if (row && version !== row.v)
    throw new HttpError(409, 'stale_key', 'This device needs the new keys.');
}

/** Aborts a batch if the key version changed after it was checked (review 0005, L1). */
const keyGuard = (env: Env, scope: 'space' | 'user', id: string, version: number) =>
  env.DB.prepare(
    `INSERT INTO quota_guard (x) SELECT NULL WHERE (${
      scope === 'space'
        ? 'SELECT key_version FROM spaces WHERE id = ?1'
        : 'SELECT personal_key_version FROM users WHERE id = ?1'
    }) IS NOT ?2`,
  ).bind(id, version);

const keysChanged = () => new HttpError(409, 'stale_key', 'This device needs the new keys.');

export const push = new Hono<AppEnv>();
push.use('*', requireAuth);

/** The VAPID public key (null when push is not set up) and the user's quiet hours. */
push.get('/config', async (c) => {
  const row = await c.env.DB.prepare(
    'SELECT quiet_start, quiet_end, quiet_tz FROM users WHERE id = ?',
  )
    .bind(c.var.user.id)
    .first<{ quiet_start: number | null; quiet_end: number | null; quiet_tz: string | null }>();
  // One the push service turns away isn't a subscription: the device makes a new one.
  const subscribed = await c.env.DB.prepare(
    'SELECT 1 FROM push_subs WHERE device_id = ? AND failures = 0',
  )
    .bind(c.var.session.device_id)
    .first();
  return c.json({
    key: vapidKeys(c.env)?.publicKey ?? null,
    subscribed: !!subscribed,
    /** False when notifications have stopped going out, for everyone. */
    running: await remindersRunning(c.env),
    quiet:
      row?.quiet_start != null && row.quiet_end != null && row.quiet_tz
        ? { start: row.quiet_start, end: row.quiet_end, tz: row.quiet_tz }
        : null,
  });
});

push.put('/subscription', async (c) => {
  if (!vapidKeys(c.env)) throw new HttpError(501, 'push_unavailable');
  const input = await body(
    c,
    v.strictObject({
      endpoint: v.pipe(v.string(), v.maxLength(1024)),
      p256dh: v.pipe(B64, v.length(87)), // 65-byte uncompressed P-256 point
      auth: v.pipe(B64, v.length(22)), // 16-byte secret
    }),
  );
  if (!isPushEndpoint(input.endpoint))
    throw new HttpError(422, 'invalid', 'Not a browser push address');
  if (fromB64Url(input.p256dh)[0] !== 4) throw new HttpError(422, 'invalid', 'Bad key');
  await rateLimit(c.env, `push-sub:${c.var.user.id}`, 30, 3600);
  const device = c.var.session.device_id;
  // The same browser can move between accounts, but only by proving it holds
  // the subscription (same keys). A leaked endpoint alone can't take it over.
  const existing = await c.env.DB.prepare(
    'SELECT user_id, p256dh, auth FROM push_subs WHERE endpoint = ?',
  )
    .bind(input.endpoint)
    .first<{ user_id: string; p256dh: string; auth: string }>();
  if (
    existing &&
    existing.user_id !== c.var.user.id &&
    (existing.p256dh !== input.p256dh || existing.auth !== input.auth)
  )
    throw new HttpError(409, 'endpoint_in_use');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? OR device_id = ?').bind(
      input.endpoint,
      device,
    ),
    c.env.DB.prepare(
      'INSERT INTO push_subs (id, user_id, device_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(newId(), c.var.user.id, device, input.endpoint, input.p256dh, input.auth, Date.now()),
  ]);
  return c.json({ ok: true });
});

/** Turned off on this device. With no other device left, the reminders go too. */
push.delete('/subscription', async (c) => {
  const uid = c.var.user.id;
  const noneLeft = 'NOT EXISTS (SELECT 1 FROM push_subs WHERE user_id = ?1)';
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM push_subs WHERE device_id = ? AND user_id = ?').bind(
      c.var.session.device_id,
      uid,
    ),
    c.env.DB.prepare(
      `DELETE FROM reminders WHERE target_user_id = ?1 AND kind = 'reminder' AND ${noneLeft}`,
    ).bind(uid),
    c.env.DB.prepare(`DELETE FROM reminder_lists WHERE target_user_id = ?1 AND ${noneLeft}`).bind(
      uid,
    ),
  ]);
  return c.json({ ok: true });
});

push.put('/quiet', async (c) => {
  const Minute = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1439));
  const input = await body(
    c,
    v.union([
      v.strictObject({ start: Minute, end: Minute, tz: v.pipe(v.string(), v.maxLength(64)) }),
      v.null(),
    ]),
  );
  if (input && !isTimeZone(input.tz)) throw new HttpError(422, 'invalid', 'Unknown time zone');
  await c.env.DB.prepare(
    'UPDATE users SET quiet_start = ?, quiet_end = ?, quiet_tz = ? WHERE id = ?',
  )
    .bind(input?.start ?? null, input?.end ?? null, input?.tz ?? null, c.var.user.id)
    .run();
  return c.json({ ok: true });
});

/** Notify the partner (or my own other devices) now, or when their quiet hours end. */
push.post('/notify', async (c) => {
  const uid = c.var.user.id;
  const input = await body(
    c,
    v.strictObject({
      space_id: Id,
      key_version: KeyVersion,
      to: v.picklist(['partner', 'me']),
      payload: SealedPayload,
      ttl_seconds: v.optional(
        v.pipe(v.number(), v.integer(), v.minValue(60), v.maxValue(7 * 86_400)),
      ),
    }),
  );
  await requireMember(c.env, input.space_id, uid);
  await requireCurrentKey(c.env, 'space', input.space_id, input.key_version);
  await rateLimit(c.env, `notify:${uid}`, num(c.env.MAX_PUSHES_PER_HOUR, 60), 3600);
  if (!vapidKeys(c.env)) return c.json({ sent: 0, deferred: 0 });
  const payload = pack(input.payload);
  const targets =
    input.to === 'me'
      ? []
      : (
          await c.env.DB.prepare(
            `SELECT u.id AS user_id, u.quiet_start, u.quiet_end, u.quiet_tz
               FROM memberships m JOIN users u ON u.id = m.user_id
              WHERE m.space_id = ? AND m.user_id != ?`,
          )
            .bind(input.space_id, uid)
            .all<{
              user_id: string;
              quiet_start: number | null;
              quiet_end: number | null;
              quiet_tz: string | null;
            }>()
        ).results;
  const now = Date.now();
  const ttl = input.ttl_seconds ?? 86_400;
  // A test, or a word to my own devices: sent while the app waits, so it can
  // say whether it went.
  if (input.to === 'me') {
    const result = await deliver(
      c.env,
      uid,
      { space_id: input.space_id, key_version: input.key_version, scope: 'space', payload },
      { ttlSeconds: ttl, urgency: 'high' },
      now,
    );
    return c.json({ queued: result.delivered, deferred: 0, failed: result.again });
  }
  let deferred = 0;
  let queued = 0;
  const sendNow: { id: string; target: string }[] = [];
  for (const t of targets) {
    const until = quietUntil(now, { start: t.quiet_start, end: t.quiet_end, tz: t.quiet_tz });
    const id = newId();
    // Kept until a device has it, so a push service that's busy, or a Worker
    // that stops, loses nothing: the cron tries again. One to send now is
    // claimed, so the cron leaves it alone meanwhile, and is only kept for
    // someone who uses notifications.
    // At most MAX_DEFERRED per sender and target: a new one replaces the oldest.
    let kept = true;
    try {
      const results = await c.env.DB.batch([
        keyGuard(c.env, 'space', input.space_id, input.key_version),
        c.env.DB.prepare(
          `DELETE FROM reminders WHERE id IN (
             SELECT id FROM reminders
              WHERE target_user_id = ?1 AND sender_user_id = ?2 AND kind = 'deferred'
              ORDER BY created_at DESC LIMIT -1 OFFSET ?3)`,
        ).bind(t.user_id, uid, MAX_DEFERRED_PER_TARGET - 1),
        c.env.DB.prepare(
          `INSERT INTO reminders (id, space_id, target_user_id, sender_user_id, kind, scope, fire_at, key_version, payload, created_at, expires_at, claimed_at, attempts)
           SELECT ?1, ?2, ?3, ?4, 'deferred', 'space', ?5, ?6, ?7, ?8, ?9, ?10, ?11
            WHERE ?10 IS NULL
               OR EXISTS (SELECT 1 FROM push_subs WHERE user_id = ?3)
               OR EXISTS (SELECT 1 FROM reminder_lists WHERE target_user_id = ?3)`,
        ).bind(
          id,
          input.space_id,
          t.user_id,
          uid,
          until ?? now,
          input.key_version,
          payload,
          now,
          now + ttl * 1000,
          until === null ? now : null,
          until === null ? 1 : 0,
        ),
      ]);
      kept = !!results[2]?.meta.changes;
    } catch (err) {
      if (isQuotaAbort(err)) throw keysChanged();
      throw err;
    }
    if (until !== null) deferred++;
    else {
      queued++;
      if (kept) sendNow.push({ id, target: t.user_id });
    }
  }
  // Sending happens after the response, so its timing reveals nothing to the caller.
  c.executionCtx.waitUntil(
    Promise.all(
      sendNow.map(({ id, target }) =>
        sendRow(
          c.env,
          {
            id,
            space_id: input.space_id,
            target_user_id: target,
            kind: 'deferred',
            key_version: input.key_version,
            scope: 'space',
            payload,
            expires_at: now + ttl * 1000,
            attempts: 1,
            sent_to: '',
          },
          20,
          now,
        ).catch(() => undefined),
      ),
    ),
  );
  return c.json({ queued, deferred });
});

/* ---------- reminders (ADR 0018) ---------- */

const Tag = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{22}$/));
const Time = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(2 ** 48));
const ListUpload = v.strictObject({
  to: v.picklist(['me', 'partner']),
  list: v.picklist(['private', 'shared']),
  digest: Tag,
  /** Which key sealed them: mine, or the shared one (for the partner). */
  key_version: KeyVersion,
  /** Everything in the list. The ones without a payload are past: kept if they're still here. */
  items: v.pipe(
    v.array(
      v.strictObject({
        uid: Tag,
        fire_at: Time,
        expires_at: Time,
        payload: v.optional(SealedPayload),
      }),
    ),
    v.maxLength(2 * MAX_REMINDERS),
  ),
});
type ListUpload = v.InferOutput<typeof ListUpload>;
const Lists = v.strictObject({
  space_id: Id,
  /** The last change this device has seen: it must have seen them all. */
  cursor: v.pipe(v.number(), v.integer(), v.minValue(0)),
  lists: v.pipe(v.array(ListUpload), v.minLength(1), v.maxLength(3)),
  /** My time zone and clock, sealed with the space key for my partner's devices. */
  clock: v.optional(v.strictObject({ key_version: KeyVersion, payload: SealedPayload })),
});
/** Versions of the app before lists: one list of everything. */
const OldList = v.strictObject({
  space_id: Id,
  items: v.pipe(
    v.array(v.strictObject({ fire_at: Time, key_version: KeyVersion, payload: SealedPayload })),
    v.maxLength(OLD_MAX_REMINDERS),
  ),
});

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

interface PartnerRow {
  user_id: string;
  digest: string | null;
  clock: ArrayBuffer | null;
  clock_key_version: number | null;
}
/** My partner in a space, if their devices keep lists and they have the current keys. */
const partnerOf = (env: Env, spaceId: string, uid: string) =>
  env.DB.prepare(
    `SELECT m.user_id, p.clock, p.clock_key_version,
            (SELECT digest FROM reminder_lists s WHERE s.space_id = m.space_id
                AND s.target_user_id = m.user_id AND s.list = 'shared') AS digest
       FROM memberships m
       JOIN reminder_lists p ON p.space_id = m.space_id AND p.target_user_id = m.user_id AND p.list = 'private'
       JOIN spaces x ON x.id = m.space_id
      WHERE m.space_id = ?1 AND m.user_id != ?2 AND m.key_version >= x.key_version`,
  )
    .bind(spaceId, uid)
    .first<PartnerRow>();

/** What the server holds, so a device uploads only what differs. */
push.get('/reminders', async (c) => {
  const uid = c.var.user.id;
  const spaceId = c.req.query('space_id') ?? '';
  await requireMember(c.env, spaceId, uid);
  const mine = await c.env.DB.prepare(
    'SELECT list, digest FROM reminder_lists WHERE space_id = ? AND target_user_id = ?',
  )
    .bind(spaceId, uid)
    .all<{ list: 'private' | 'shared'; digest: string }>();
  const subscribed = await c.env.DB.prepare('SELECT 1 FROM push_subs WHERE user_id = ?')
    .bind(uid)
    .first();
  const partner = await partnerOf(c.env, spaceId, uid);
  const digest = (list: string) => mine.results.find((r) => r.list === list)?.digest ?? null;
  const clock = partner?.clock ? new Uint8Array(partner.clock) : null;
  return c.json({
    // Kept for a phone whose subscription went missing, too: it comes back.
    wanted: !!vapidKeys(c.env) && (!!subscribed || mine.results.length > 0),
    mine: { private: digest('private'), shared: digest('shared') },
    partner:
      partner && clock && partner.clock_key_version
        ? {
            shared: partner.digest,
            clock: {
              key_version: partner.clock_key_version,
              nonce: toB64Url(clock.subarray(0, NONCE_BYTES)),
              ciphertext: toB64Url(clock.subarray(NONCE_BYTES)),
            },
          }
        : null,
  });
});

const behind = () =>
  new HttpError(409, 'behind', 'Something changed since this device last synced.');

/**
 * Makes the lists match what a device planned: adds what's new, removes what's
 * gone, and leaves the rest alone, tries and all. A device that hasn't seen
 * every change is turned away, so an old copy never replaces a newer one.
 */
async function putLists(c: Context<AppEnv>, input: v.InferOutput<typeof Lists>) {
  const uid = c.var.user.id;
  const db = c.env.DB;
  const now = Date.now();
  const partner = input.lists.some((l) => l.to === 'partner')
    ? await partnerOf(c.env, input.space_id, uid)
    : null;
  const statements: D1PreparedStatement[] = [];
  const guard = (sql: string, ...values: (string | number)[]) =>
    statements.push(db.prepare(`INSERT INTO quota_guard (x) SELECT NULL ${sql}`).bind(...values));
  for (const l of input.lists) {
    const forMe = l.to === 'me';
    if (!forMe && l.list !== 'shared') throw new HttpError(422, 'invalid');
    if (!forMe && !partner) throw new HttpError(409, 'not_wanted');
    const target = forMe ? uid : (partner?.user_id as string);
    const scope = forMe ? 'user' : 'space';
    await requireCurrentKey(c.env, scope, forMe ? uid : input.space_id, l.key_version);
    statements.push(keyGuard(c.env, scope, forMe ? uid : input.space_id, l.key_version));
    // Seen every change this list is made from? (Checked in the same step.)
    if (l.list === 'shared')
      guard(
        "WHERE EXISTS (SELECT 1 FROM records WHERE space_id = ?1 AND scope = 'space' AND rev > ?2)",
        input.space_id,
        input.cursor,
      );
    else
      guard(
        "WHERE EXISTS (SELECT 1 FROM records WHERE space_id = ?1 AND scope = 'user' AND owner_user_id = ?3 AND rev > ?2)",
        input.space_id,
        input.cursor,
        uid,
      );
    const add: ListUpload['items'] = [];
    for (const i of l.items) {
      if (i.fire_at > now + HORIZON_MS)
        throw new HttpError(422, 'invalid', 'Reminders reach at most 60 days ahead');
      if (i.expires_at <= i.fire_at || i.expires_at > i.fire_at + MAX_LIFETIME_MS)
        throw new HttpError(422, 'invalid', 'Bad reminder times');
      // Older ones would jump the queue for everyone (review 0003, M1).
      if (i.payload && i.fire_at > now - JUST_PASSED_MS && i.expires_at > now) add.push(i);
    }
    if (add.length > MAX_REMINDERS) throw new HttpError(422, 'invalid', 'Too many reminders');
    statements.push(
      // Also what an older version of the app left here (no uid).
      db
        .prepare(
          `DELETE FROM reminders
            WHERE target_user_id = ?1 AND space_id = ?2 AND kind = 'reminder' AND list = ?3
              AND (uid IS NULL OR uid NOT IN (SELECT value FROM json_each(?4)))`,
        )
        .bind(target, input.space_id, l.list, JSON.stringify(l.items.map((i) => i.uid))),
      db
        .prepare(
          `INSERT OR IGNORE INTO reminders
             (id, space_id, target_user_id, sender_user_id, kind, list, scope, uid, fire_at, expires_at, key_version, payload, created_at)
           SELECT json_extract(value, '$[0]'), ?1, ?2, ?3, 'reminder', ?4, ?5, json_extract(value, '$[1]'),
                  json_extract(value, '$[2]'), json_extract(value, '$[3]'), ?6, unhex(json_extract(value, '$[4]')), ?7
             FROM json_each(?8)`,
        )
        .bind(
          input.space_id,
          target,
          uid,
          l.list,
          scope,
          l.key_version,
          now,
          JSON.stringify(
            add.map((i) => [
              newId(),
              i.uid,
              i.fire_at,
              i.expires_at,
              hex(pack(i.payload as NonNullable<typeof i.payload>)),
            ]),
          ),
        ),
      // They go with the account of whoever uploaded the list last, as its digest does.
      db
        .prepare(
          `UPDATE reminders SET sender_user_id = ?4
            WHERE target_user_id = ?1 AND space_id = ?2 AND kind = 'reminder' AND list = ?3
              AND sender_user_id IS NOT ?4`,
        )
        .bind(target, input.space_id, l.list, uid),
      db
        .prepare(
          `INSERT INTO reminder_lists (space_id, target_user_id, list, digest, uploader_user_id, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT (space_id, target_user_id, list)
           DO UPDATE SET digest = ?4, uploader_user_id = ?5, updated_at = ?6`,
        )
        .bind(input.space_id, target, l.list, l.digest, uid, now),
    );
  }
  if (input.clock) {
    await requireCurrentKey(c.env, 'space', input.space_id, input.clock.key_version);
    statements.push(
      db
        .prepare(
          `UPDATE reminder_lists SET clock = ?3, clock_key_version = ?4
            WHERE space_id = ?1 AND target_user_id = ?2 AND list = 'private'`,
        )
        .bind(input.space_id, uid, pack(input.clock.payload), input.clock.key_version),
    );
  }
  try {
    await db.batch(statements);
  } catch (err) {
    // The keys were checked just now, so it's a change this device hasn't seen.
    if (isQuotaAbort(err)) throw behind();
    throw err;
  }
  return c.json({ ok: true });
}

/**
 * A version of the app before lists replaces everything it had here. The
 * lists' digests go, so a newer device puts its own back.
 */
async function putOldList(c: Context<AppEnv>, input: v.InferOutput<typeof OldList>) {
  const uid = c.var.user.id;
  for (const item of input.items) await requireCurrentKey(c.env, 'user', uid, item.key_version);
  const now = Date.now();
  for (const item of input.items) {
    if (item.fire_at > now + HORIZON_MS)
      throw new HttpError(422, 'invalid', 'Reminders reach at most 60 days ahead');
  }
  // Only future reminders: past ones would jump the queue for everyone (review M1).
  const future = input.items.filter((i) => i.fire_at > now);
  const versions = [...new Set(input.items.map((i) => i.key_version))];
  try {
    await c.env.DB.batch([
      ...versions.map((k) => keyGuard(c.env, 'user', uid, k)),
      // Ones already due stay until they're sent: older devices leave them
      // out of the new list. (Only the latest few, so uploads can't pile up.)
      c.env.DB.prepare(
        `DELETE FROM reminders
          WHERE target_user_id = ?1 AND space_id = ?2 AND kind = 'reminder'
            AND (fire_at > ?3 OR id NOT IN (
              SELECT id FROM reminders
               WHERE target_user_id = ?1 AND space_id = ?2 AND kind = 'reminder' AND fire_at <= ?3
               ORDER BY fire_at DESC LIMIT ?4))`,
      ).bind(uid, input.space_id, now, OLD_MAX_REMINDERS),
      c.env.DB.prepare('DELETE FROM reminder_lists WHERE target_user_id = ? AND space_id = ?').bind(
        uid,
        input.space_id,
      ),
      ...future.map((item) =>
        c.env.DB.prepare(
          `INSERT INTO reminders (id, space_id, target_user_id, sender_user_id, kind, scope, fire_at, key_version, payload, created_at)
           VALUES (?, ?, ?, ?, 'reminder', 'user', ?, ?, ?, ?)`,
        ).bind(
          newId(),
          input.space_id,
          uid,
          uid,
          item.fire_at,
          item.key_version,
          pack(item.payload),
          now,
        ),
      ),
    ]);
  } catch (err) {
    if (isQuotaAbort(err)) throw keysChanged();
    throw err;
  }
  return c.json({ ok: true, stored: future.length });
}

push.put('/reminders', async (c) => {
  const input = await body(c, v.union([Lists, OldList]));
  await requireMember(c.env, input.space_id, c.var.user.id);
  await rateLimit(c.env, `reminders:${c.var.user.id}`, 240, 3600);
  return 'lists' in input ? putLists(c, input) : putOldList(c, input);
});
