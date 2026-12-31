// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Delivery: wraps an end-to-end encrypted notification for each of a user's
 * push subscriptions and sends it. The Worker never sees notification text:
 * `payload` is `nonce || ciphertext` sealed with the space key on the
 * sender's device (core `sealNotification`).
 */
import { type Env, num } from '../env';
import { bytesOf, toB64Url } from '../lib/crypto';
import { encryptPush } from './encrypt';
import { isPushEndpoint, type VapidKeys, vapidAuthorization } from './vapid';

/** Raw bytes of nonce || ciphertext accepted per notification (fits the 4 KB push limit once wrapped). */
export const MAX_PAYLOAD_BYTES = 2800;
/**
 * Local end-to-end tests only (EMAIL_PROVIDER 'dev-outbox', same switch as the
 * email outbox): pushes are recorded, fully encrypted, instead of sent, and
 * served at GET /dev/pushes on localhost.
 */
export const devPushes: { endpoint: string; body: string; ttl: string; urgency: string }[] = [];

/** A subscription that fails this many times in a row (other than 404/410) is dropped. */
const MAX_FAILURES = 10;

export interface Sealed {
  space_id: string;
  key_version: number;
  /** Which key sealed it: the space key (partner notifications) or the recipient's personal key (reminders). */
  scope: 'space' | 'user';
  /** nonce || ciphertext */
  payload: Uint8Array;
  /** So a device that can't open it can at least say it's a reminder. */
  reminder?: boolean;
}

export function vapidKeys(env: Env): VapidKeys | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return null;
  return {
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
    subject: env.VAPID_SUBJECT || env.APP_URL || 'https://github.com/jackhale98/ours',
  };
}

/** What the service worker receives after the browser removes the Web Push layer. */
export function wrap(message: Sealed): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      s: message.space_id,
      k: message.key_version,
      c: message.scope === 'user' ? 'u' : 's',
      p: toB64Url(message.payload),
      ...(message.reminder ? { r: 1 } : {}),
    }),
  );
}

/**
 * One VAPID JWT per push-service origin, reused for an hour (it is valid for
 * 12): signing is the costly part of a send (review 0003, N4).
 */
const vapidCache = new Map<string, { header: string; until: number }>();
async function cachedVapid(endpoint: string, keys: VapidKeys, now: number): Promise<string> {
  const origin = `${keys.publicKey}|${new URL(endpoint).origin}`;
  const hit = vapidCache.get(origin);
  if (hit && hit.until > now) return hit.header;
  const header = await vapidAuthorization(endpoint, keys, now);
  vapidCache.set(origin, { header, until: now + 3_600_000 });
  return header;
}

interface SubRow {
  id: string;
  device_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** A push service that hasn't answered by now is tried again later. */
const SEND_TIMEOUT_MS = 10_000;

/** What happened with one device's push. */
type Outcome =
  | 'accepted'
  | 'gone' // the browser dropped this subscription
  | 'refused' // this message will never be taken: no point in trying again
  | 'unauthorized' // bad keys on this subscription: the app makes a new one
  | 'busy'; // worth another try

export interface DeliveryResult {
  /** Push services that accepted it. */
  delivered: number;
  /** Devices that need nothing more: they have it, or can't take it. */
  handled: string[];
  /** Some device still needs it: try again. */
  again: boolean;
  /** No device is left to send it to (none subscribed, or all have gone). */
  nobody: boolean;
  /** A push service asked to be left alone for this long. */
  waitMs: number;
  /** Outgoing requests made (Workers cap subrequests per invocation). */
  requests: number;
}

async function sendOne(
  env: Env,
  keys: VapidKeys,
  sub: SubRow,
  body: Uint8Array,
  opts: { ttlSeconds: number; urgency: 'normal' | 'high' },
  now: number,
): Promise<{ outcome: Outcome; waitMs: number }> {
  const ttl = String(Math.max(0, Math.floor(opts.ttlSeconds)));
  let encrypted: Uint8Array;
  try {
    encrypted = await encryptPush(body, b64(sub.p256dh), b64(sub.auth));
  } catch {
    // Keys no browser could have made.
    return { outcome: 'unauthorized', waitMs: 0 };
  }
  if (env.EMAIL_PROVIDER === 'dev-outbox') {
    devPushes.push({
      endpoint: sub.endpoint,
      body: toB64Url(encrypted),
      ttl,
      urgency: opts.urgency,
    });
    if (devPushes.length > 50) devPushes.shift();
    return { outcome: 'accepted', waitMs: 0 };
  }
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: await cachedVapid(sub.endpoint, keys, now),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: ttl,
        Urgency: opts.urgency,
      },
      body: encrypted,
      redirect: 'manual',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    // Unread bodies hold a connection open.
    await res.body?.cancel().catch(() => {});
    const { status } = res;
    if (status >= 200 && status < 300) return { outcome: 'accepted', waitMs: 0 };
    if (status === 404 || status === 410) return { outcome: 'gone', waitMs: 0 };
    if (status === 400 || status === 413) return { outcome: 'refused', waitMs: 0 };
    if (status === 401 || status === 403) return { outcome: 'unauthorized', waitMs: 0 };
    const after = Number(res.headers.get('Retry-After'));
    return { outcome: 'busy', waitMs: after > 0 ? after * 1000 : 0 };
  } catch {
    return { outcome: 'busy', waitMs: 0 };
  }
}

/**
 * Sends to every subscription of `userId` that isn't in `skip`, making at
 * most `budget` requests. `and` are statements that go in the same batch as
 * what was learnt about the subscriptions.
 */
export async function deliver(
  env: Env,
  userId: string,
  message: Sealed,
  opts: {
    ttlSeconds: number;
    urgency: 'normal' | 'high';
    budget?: number;
    /** Devices that have it already. */
    skip?: readonly string[];
    and?: (result: DeliveryResult) => D1PreparedStatement[];
  },
  now = Date.now(),
): Promise<DeliveryResult> {
  const result: DeliveryResult = {
    delivered: 0,
    handled: [],
    again: false,
    nobody: true,
    waitMs: 0,
    requests: 0,
  };
  const keys = vapidKeys(env);
  if (!keys) return result;
  const subs = await env.DB.prepare(
    'SELECT id, device_id, endpoint, p256dh, auth FROM push_subs WHERE user_id = ?',
  )
    .bind(userId)
    .all<SubRow>();
  const body = wrap(message);
  const updates: D1PreparedStatement[] = [];
  const drop = (id: string) =>
    updates.push(env.DB.prepare('DELETE FROM push_subs WHERE id = ?').bind(id));
  const todo: SubRow[] = [];
  for (const sub of subs.results) {
    if (!isPushEndpoint(sub.endpoint)) drop(sub.id);
    else if (opts.skip?.includes(sub.device_id)) result.nobody = false;
    else todo.push(sub);
  }
  const chosen = todo.slice(0, opts.budget ?? 20);
  if (chosen.length < todo.length) {
    result.again = true;
    result.nobody = false;
  }
  result.requests = chosen.length;
  const outcomes = await Promise.all(chosen.map((sub) => sendOne(env, keys, sub, body, opts, now)));
  for (const [i, { outcome, waitMs }] of outcomes.entries()) {
    const sub = chosen[i] as SubRow;
    if (outcome === 'gone') {
      drop(sub.id);
      continue;
    }
    result.nobody = false;
    if (outcome === 'accepted') {
      result.delivered++;
      result.handled.push(sub.device_id);
      updates.push(
        env.DB.prepare('UPDATE push_subs SET last_ok = ?, failures = 0 WHERE id = ?').bind(
          now,
          sub.id,
        ),
      );
    } else if (outcome === 'refused') {
      result.handled.push(sub.device_id);
    } else {
      result.again = true;
      result.waitMs = Math.max(result.waitMs, waitMs);
      // Counted only when the service says no to this subscription: being
      // busy or out of reach says nothing about it. The app sees the count
      // and subscribes afresh (account/notify.ts).
      if (outcome === 'unauthorized')
        updates.push(
          env.DB.prepare('UPDATE push_subs SET failures = failures + 1 WHERE id = ?').bind(sub.id),
          env.DB.prepare('DELETE FROM push_subs WHERE id = ? AND failures >= ?').bind(
            sub.id,
            MAX_FAILURES,
          ),
        );
    }
  }
  updates.push(...(opts.and?.(result) ?? []));
  if (updates.length) await env.DB.batch(updates);
  return result;
}

function b64(text: string): Uint8Array {
  const s = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

/** The most a clock change moves local time, with room to spare. */
const MAX_CLOCK_CHANGE_MS = 3 * 3_600_000;

/**
 * If `now` falls in the user's quiet hours, the instant they end; else null.
 * Quiet hours are minutes after local midnight in `tz`, and may wrap midnight.
 * They end by the clock on the wall, also on nights when it changes.
 */
export function quietUntil(
  now: number,
  quiet: { start: number | null; end: number | null; tz: string | null },
): number | null {
  const { start, end, tz } = quiet;
  if (start === null || end === null || !tz || start === end) return null;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    return null;
  }
  const minutesAt = (t: number) => {
    const parts = format.formatToParts(new Date(t));
    const h = Number(parts.find((p) => p.type === 'hour')?.value);
    const m = Number(parts.find((p) => p.type === 'minute')?.value);
    return h * 60 + m;
  };
  const inside = (minutes: number) =>
    start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  const minutes = minutesAt(now);
  if (!inside(minutes)) return null;
  // Round down to the start of the current minute, then add the wait.
  const from = now - (now % 60_000);
  const guess = from + ((end - minutes + 1440) % 1440) * 60_000;
  if (minutesAt(guess) === end) return guess;
  // The clocks change before then, so that's early or late by the change
  // (an hour, nearly always): find the first minute around it that's outside
  // quiet hours, which also covers an end time the change skips.
  for (let t = Math.max(from, guess - MAX_CLOCK_CHANGE_MS); t <= guess + MAX_CLOCK_CHANGE_MS; ) {
    if (!inside(minutesAt(t))) return t;
    t += 60_000;
  }
  return guess;
}

/** Rows per user per run, so one person's backlog can't hold up everyone else's. */
const PER_USER_PER_RUN = 10;
/**
 * Rows and outgoing requests per run, by default within the Workers Free
 * plan's 50 subrequests per invocation; PUSH_ROWS_PER_RUN and
 * PUSH_REQUESTS_PER_RUN raise them on Workers Paid.
 */
const ROWS_PER_RUN = 40;
const REQUESTS_PER_RUN = 40;
/** Sent at the same time, so one slow push service doesn't hold up everyone (Workers allow 6 connections). */
const AT_ONCE = 6;
/**
 * A run starts no new delivery after this long, so that with the time a send
 * may take it ends well inside CLAIM_MS: a slow run can't overlap the next
 * one's claims and send something twice.
 */
const RUN_MS = 45_000;
/** A claimed row that was not finished (the Worker stopped) is tried again after this long. */
const CLAIM_MS = 2 * 60_000;
/** Minutes to wait after each failed try, then hourly, until it's no use any more. */
const RETRY_MINUTES = [1, 1, 2, 3, 5, 10, 15, 30, 60];
const MAX_WAIT_MS = 15 * 60_000;
/** Reminders from versions of the app that don't say how long they're good for. */
const REMINDER_TTL_MS = 3_600_000;
/** How long a partner notification stays worth delivering when the sender didn't say (as in /push/notify). */
const DEFERRED_TTL_MS = 86_400_000;
/** Sent reminders are remembered this long (their text is gone). */
const REMEMBER_MS = 86_400_000;
/** The cron hasn't finished for this long: something's wrong. */
const LATE_MS = 5 * 60_000;
/** A reminder nobody has tried to send for this long: the cron isn't keeping up. */
const OVERDUE_MS = 10 * 60_000;

const EXPIRES_SQL = `COALESCE(expires_at,
  CASE kind WHEN 'reminder' THEN fire_at + ${REMINDER_TTL_MS} ELSE created_at + ${DEFERRED_TTL_MS} END)`;

export interface QueuedRow {
  id: string;
  space_id: string;
  target_user_id: string;
  kind: 'reminder' | 'deferred';
  key_version: number;
  scope: 'space' | 'user';
  payload: ArrayBuffer | Uint8Array;
  expires_at: number;
  /** Tries so far, this one included. */
  attempts: number;
  /** Devices that have it, comma-separated. */
  sent_to: string;
}

/**
 * Sends one claimed row to the devices that don't have it yet, and in the
 * same step records what happened: finished, or when to try again. A device
 * that couldn't be reached is tried again until the row expires, without
 * repeating it on the others. With no device left it waits, in case the
 * phone subscribes again in time.
 */
export async function sendRow(env: Env, r: QueuedRow, budget: number, now: number) {
  const before = r.sent_to ? r.sent_to.split(',') : [];
  const db = env.DB;
  return deliver(
    env,
    r.target_user_id,
    {
      space_id: r.space_id,
      key_version: r.key_version,
      scope: r.scope,
      payload: bytesOf(r.payload),
      reminder: r.kind === 'reminder',
    },
    {
      ttlSeconds: (r.expires_at - now) / 1000,
      urgency: 'high',
      budget,
      skip: before,
      and: (result) => {
        const sentTo = [...before, ...result.handled];
        if (!result.again && sentTo.length)
          return [
            r.kind === 'deferred'
              ? db.prepare('DELETE FROM reminders WHERE id = ?').bind(r.id)
              : db
                  .prepare(
                    "UPDATE reminders SET done_at = ?2, claimed_at = NULL, payload = X'' WHERE id = ?1",
                  )
                  .bind(r.id, now),
          ];
        const minutes = RETRY_MINUTES[Math.min(r.attempts, RETRY_MINUTES.length) - 1] ?? 1;
        const wait = Math.max(minutes * 60_000, Math.min(result.waitMs, MAX_WAIT_MS));
        return [
          db
            .prepare(
              'UPDATE reminders SET claimed_at = NULL, sent_to = ?2, next_at = ?3 WHERE id = ?1',
            )
            .bind(r.id, sentTo.join(','), result.nobody ? null : now + wait),
        ];
      },
    },
    now,
  );
}

/**
 * Cron: sends due reminders and notifications that are held or couldn't be
 * sent. Fair across users (a few rows each per run), bounded per run, and
 * retried until they expire. One row's trouble never stops the others.
 */
export async function sendDue(env: Env, now = Date.now()): Promise<number> {
  if (!vapidKeys(env)) return 0;
  const rowsPerRun = num(env.PUSH_ROWS_PER_RUN, ROWS_PER_RUN);
  const requestsPerRun = num(env.PUSH_REQUESTS_PER_RUN, REQUESTS_PER_RUN);
  const started = Date.now();
  await env.DB.prepare(
    `DELETE FROM reminders WHERE (fire_at <= ?1 AND done_at IS NULL AND (${EXPIRES_SQL} <= ?1
        OR NOT EXISTS (SELECT 1 FROM memberships m
                        WHERE m.space_id = reminders.space_id AND m.user_id = reminders.target_user_id)))`,
  )
    .bind(now)
    .run();
  const due = await env.DB.prepare(
    `SELECT id, space_id, target_user_id, kind, key_version, scope, payload, attempts, sent_to,
            ${EXPIRES_SQL} AS expires_at FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY target_user_id ORDER BY fire_at) AS n
         FROM reminders r
        WHERE fire_at <= ?1 AND done_at IS NULL
          AND (next_at IS NULL OR next_at <= ?1)
          AND (claimed_at IS NULL OR claimed_at < ?2)
          AND EXISTS (SELECT 1 FROM push_subs s WHERE s.user_id = r.target_user_id)
     ) WHERE n <= ?3
     -- Everyone's first due row before anyone's second (review 0003, N1).
     ORDER BY n, fire_at
     LIMIT ?4`,
  )
    .bind(now, now - CLAIM_MS, PER_USER_PER_RUN, rowsPerRun)
    .all<QueuedRow>();
  let sent = 0;
  let failed = 0;
  if (due.results.length) {
    // Claim first, so an overlapping run cannot send the same one twice.
    const claimed = await env.DB.prepare(
      `UPDATE reminders SET claimed_at = ?1, attempts = attempts + 1
        WHERE id IN (SELECT value FROM json_each(?2)) AND (claimed_at IS NULL OR claimed_at < ?3)
        RETURNING id, attempts`,
    )
      .bind(now, JSON.stringify(due.results.map((r) => r.id)), now - CLAIM_MS)
      .all<{ id: string; attempts: number }>();
    const tries = new Map(claimed.results.map((r) => [r.id, r.attempts]));
    const rows = due.results
      .filter((r) => tries.has(r.id))
      .map((r) => ({ ...r, attempts: tries.get(r.id) ?? 1 }));
    let budget = requestsPerRun;
    const worker = async () => {
      // With nothing left to spend, whoever still holds some carries on.
      while (rows.length && budget > 0 && Date.now() - started <= RUN_MS) {
        const r = rows.shift() as (typeof rows)[number];
        // Set aside before sending: the others run at the same time.
        const mine = Math.min(budget, 5);
        budget -= mine;
        try {
          const result = await sendRow(env, r, mine, now);
          budget += mine - result.requests;
          sent += result.delivered;
        } catch {
          // The database, most likely. The claim runs out and it's tried again.
          failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, rows.length) }, worker));
    // Not attempted this run for lack of room: unclaim without using up a try.
    if (rows.length)
      await env.DB.prepare(
        `UPDATE reminders SET claimed_at = NULL, attempts = attempts - 1
          WHERE id IN (SELECT value FROM json_each(?))`,
      )
        .bind(JSON.stringify(rows.map((r) => r.id)))
        .run();
  }
  // Counts only, so that trouble shows in the logs.
  if (failed) console.error(JSON.stringify({ job: 'reminders', sent, failed }));
  await env.DB.prepare(
    `INSERT INTO job_runs (name, ran_at) VALUES ('reminders', ?1)
     ON CONFLICT (name) DO UPDATE SET ran_at = ?1`,
  )
    .bind(now)
    .run();
  return sent;
}

/** Hourly: forgets reminders that were sent a day ago or more. */
export const forgetSent = (env: Env, now: number) =>
  env.DB.prepare('DELETE FROM reminders WHERE done_at < ?').bind(now - REMEMBER_MS);

/**
 * Whether reminders are going out: the cron has finished lately, and nothing
 * due has been left untouched. True before its first run (a new server, or a
 * local one, where nothing runs it).
 */
export async function remindersRunning(env: Env, now = Date.now()): Promise<boolean> {
  if (!vapidKeys(env)) return true;
  const row = await env.DB.prepare(
    `SELECT (SELECT ran_at FROM job_runs WHERE name = 'reminders') AS ran_at,
            EXISTS (SELECT 1 FROM reminders r
                     WHERE done_at IS NULL AND fire_at < ?1 AND attempts = 0
                       AND EXISTS (SELECT 1 FROM push_subs s
                                    WHERE s.user_id = r.target_user_id AND s.created_at < ?1)) AS overdue`,
  )
    .bind(now - OVERDUE_MS)
    .first<{ ran_at: number | null; overdue: number }>();
  if (row?.overdue) return false;
  return row?.ran_at == null || row.ran_at > now - LATE_MS;
}
