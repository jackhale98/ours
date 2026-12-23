// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Invites carry key material wrapped with a secret that only exists in the
 * invite link's fragment; the server stores ciphertext it cannot open.
 *
 * Hardening (review finding M4): invite ids are stored hashed; the first
 * account to fetch an invite claims it and nobody else can fetch it; the
 * wrapped blob is erased when the invite is accepted; invites expire in 24 h;
 * creating a new invite replaces the creator's previous unused one.
 *
 * Kinds: 'partner' (first invite: joins the space), 'device' (link another of
 * my devices), 'rekey' (new space keys for my partner after a rotation, ADR
 * 0013: only the other member of the space can claim it; nobody joins).
 */
import { Hono } from 'hono';
import * as v from 'valibot';
import { type AppEnv, requireAuth } from '../auth/session';
import { num } from '../env';
import { bytesOf, fromB64Url, hashToken, newId, toB64Url } from '../lib/crypto';
import { body, HttpError } from '../lib/http';
import { requireMember } from '../lib/members';
import { isQuotaAbort } from '../lib/quota';
import { rateLimit } from '../lib/ratelimit';
import { leaveStatements, REKEY_WINDOW_MS, rotationOff } from './spaces';

const INVITE_HOURS = 24;
const NONCE_BYTES = 24;
const MAX_WRAPPED = 64 * 1024;

const B64 = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]+$/));
const Wrapped = v.strictObject({
  nonce: v.pipe(B64, v.length(32)),
  ciphertext: v.pipe(B64, v.maxLength(Math.ceil((MAX_WRAPPED * 4) / 3))),
});
const InviteIdParam = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{8,64}$/));

function pack(w: v.InferOutput<typeof Wrapped>): Uint8Array {
  const nonce = fromB64Url(w.nonce);
  const ct = fromB64Url(w.ciphertext);
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce);
  out.set(ct, nonce.length);
  return out;
}
function unpack(bytes: Uint8Array) {
  return {
    nonce: toB64Url(bytes.subarray(0, NONCE_BYTES)),
    ciphertext: toB64Url(bytes.subarray(NONCE_BYTES)),
  };
}
function inviteId(raw: string): string {
  const r = v.safeParse(InviteIdParam, raw);
  if (!r.success) throw new HttpError(404, 'not_found');
  return r.output;
}

export const invites = new Hono<AppEnv>();
invites.use('*', requireAuth);

invites.post('/', async (c) => {
  const uid = c.var.user.id;
  const input = await body(
    c,
    v.variant('kind', [
      v.strictObject({ kind: v.literal('partner'), space_id: v.string(), wrapped: Wrapped }),
      v.strictObject({ kind: v.literal('device'), wrapped: Wrapped }),
      v.strictObject({
        kind: v.literal('rekey'),
        space_id: v.string(),
        key_version: v.pipe(v.number(), v.integer(), v.minValue(2)),
        wrapped: Wrapped,
      }),
    ]),
  );
  await rateLimit(c.env, `invite:${uid}`, 20, 86_400);
  let spaceId: string | null = null;
  if (input.kind === 'partner') {
    await requireMember(c.env, input.space_id, uid);
    const members = await c.env.DB.prepare(
      'SELECT COUNT(*) AS n FROM memberships WHERE space_id = ?',
    )
      .bind(input.space_id)
      .first<{ n: number }>();
    if ((members?.n ?? 0) >= 2)
      throw new HttpError(409, 'space_full', 'This space already has two people.');
    spaceId = input.space_id;
  }
  let keyVersion: number | null = null;
  if (input.kind === 'rekey') {
    await requireMember(c.env, input.space_id, uid);
    if (c.env.ROTATION !== 'on') throw rotationOff();
    // Only the person who made the latest rotation, for its version, and
    // only for a while after it (review 0005, M4): a member who signs in
    // again on a removed device can't hand the partner keys of its choosing.
    const s = await c.env.DB.prepare(
      `SELECT key_version, rotated_by, rotated_at,
              (SELECT COUNT(*) FROM memberships WHERE space_id = ?1) AS n
         FROM spaces WHERE id = ?1`,
    )
      .bind(input.space_id)
      .first<{
        key_version: number;
        rotated_by: string | null;
        rotated_at: number | null;
        n: number;
      }>();
    if ((s?.n ?? 0) < 2) throw new HttpError(409, 'no_partner');
    if (
      s?.rotated_by !== uid ||
      Date.now() - (s.rotated_at ?? 0) > REKEY_WINDOW_MS ||
      s.key_version !== input.key_version
    )
      throw new HttpError(
        409,
        'not_rotator',
        'Only the person who changed the keys can send a key update link, for two weeks after.',
      );
    spaceId = input.space_id;
    keyVersion = input.key_version;
  }
  const raw = newId();
  const now = Date.now();
  await c.env.DB.batch([
    // One live invite per creator, kind and space.
    c.env.DB.prepare(
      'DELETE FROM invites WHERE created_by = ? AND kind = ? AND space_id IS ? AND used_at IS NULL',
    ).bind(uid, input.kind, spaceId),
    c.env.DB.prepare(
      'INSERT INTO invites (id, space_id, kind, wrapped, created_by, expires_at, key_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      await hashToken(raw),
      spaceId,
      input.kind,
      pack(input.wrapped),
      uid,
      now + INVITE_HOURS * 3_600_000,
      keyVersion,
    ),
  ]);
  return c.json({ id: raw, expires_at: now + INVITE_HOURS * 3_600_000 }, 201);
});

/** Fetching claims the invite for the caller; anyone else then gets 404. */
invites.get('/:id', async (c) => {
  const uid = c.var.user.id;
  await rateLimit(c.env, `invite-fetch:${uid}`, 30, 3600);
  const idHash = await hashToken(inviteId(c.req.param('id')));
  const row = await c.env.DB.prepare(
    `UPDATE invites SET claimed_by = ?1
      WHERE id = ?2 AND used_at IS NULL AND expires_at > ?3 AND (claimed_by IS NULL OR claimed_by = ?1)
        AND ((kind = 'device' AND created_by = ?1)
          OR (kind = 'partner' AND created_by != ?1)
          OR (kind = 'rekey' AND created_by != ?1
              AND EXISTS (SELECT 1 FROM memberships WHERE space_id = invites.space_id AND user_id = ?1)
              AND key_version = (SELECT key_version FROM spaces WHERE id = invites.space_id)))
      RETURNING kind, space_id, wrapped, created_by, expires_at, key_version`,
  )
    .bind(uid, idHash, Date.now())
    .first<{
      kind: 'partner' | 'device' | 'rekey';
      space_id: string | null;
      wrapped: ArrayBuffer;
      created_by: string;
      expires_at: number;
      key_version: number | null;
    }>();
  if (!row)
    throw new HttpError(404, 'not_found', 'This invite has expired, was used, or isn’t for you.');
  if (row.kind === 'partner' && row.space_id) {
    const already = await c.env.DB.prepare(
      'SELECT 1 FROM memberships WHERE space_id = ? AND user_id = ?',
    )
      .bind(row.space_id, uid)
      .first();
    if (already) throw new HttpError(409, 'already_member');
  }
  return c.json({
    kind: row.kind,
    space_id: row.space_id,
    wrapped: unpack(bytesOf(row.wrapped)),
    inviter: row.created_by,
    expires_at: row.expires_at,
    key_version: row.key_version,
  });
});

/**
 * What kind of link this is, without claiming it (review 0005, I1), so a
 * set-up device doesn't use up someone else's first invite by opening it.
 * Answers only the account that could claim it.
 */
invites.get('/:id/kind', async (c) => {
  const uid = c.var.user.id;
  await rateLimit(c.env, `invite-fetch:${uid}`, 30, 3600);
  const idHash = await hashToken(inviteId(c.req.param('id')));
  const row = await c.env.DB.prepare(
    `SELECT kind, space_id, key_version FROM invites
      WHERE id = ?2 AND used_at IS NULL AND expires_at > ?3 AND (claimed_by IS NULL OR claimed_by = ?1)
        AND ((kind = 'device' AND created_by = ?1)
          OR (kind = 'partner' AND created_by != ?1)
          OR (kind = 'rekey' AND created_by != ?1
              AND EXISTS (SELECT 1 FROM memberships WHERE space_id = invites.space_id AND user_id = ?1)))`,
  )
    .bind(uid, idHash, Date.now())
    .first<{
      kind: 'partner' | 'device' | 'rekey';
      space_id: string | null;
      key_version: number | null;
    }>();
  if (!row)
    throw new HttpError(404, 'not_found', 'This invite has expired, was used, or isn’t for you.');
  return c.json(row);
});

/** Accepting adds the membership (partner) and erases the wrapped key blob. */
invites.post('/:id/accept', async (c) => {
  const uid = c.var.user.id;
  // Joining with an existing account (ADR 0016): the space it's alone in is
  // left in the same batch, so there's never a half-done join (review 0007,
  // H1). `records` is how many live records the person was shown and agreed
  // to delete with it: more than that, and nothing happens (M2).
  const input = await body(
    c,
    v.object({
      leave: v.optional(
        v.object({
          space_id: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
          records: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1_000_000)),
          // Which records those are: every live one must be among them (I9).
          ids: v.optional(
            v.pipe(
              v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
              v.maxLength(20_000),
            ),
          ),
        }),
      ),
    }),
  );
  const idHash = await hashToken(inviteId(c.req.param('id')));
  // This account already joined with this invite and is still in the space:
  // the first answer was lost, so give it again.
  const joined = () =>
    c.env.DB.prepare(
      `SELECT i.space_id, m.role FROM invites i
         JOIN memberships m ON m.space_id = i.space_id AND m.user_id = ?1
        WHERE i.id = ?2 AND i.claimed_by = ?1 AND i.kind = 'partner' AND i.used_at IS NOT NULL`,
    )
      .bind(uid, idHash)
      .first<{ space_id: string; role: 'a' | 'b' }>();
  const row = await c.env.DB.prepare(
    'SELECT kind, space_id FROM invites WHERE id = ? AND claimed_by = ? AND used_at IS NULL AND expires_at > ?',
  )
    .bind(idHash, uid, Date.now())
    .first<{ kind: 'partner' | 'device' | 'rekey'; space_id: string | null }>();
  if (!row) {
    const done = await joined();
    if (done) return c.json({ ok: true, ...done });
    throw new HttpError(404, 'not_found');
  }
  const now = Date.now();
  // The invite is consumed (and its key blob erased) only if the join itself
  // succeeded: a full space or a capped joiner leaves the invite intact.
  const statements = [
    c.env.DB.prepare(
      `UPDATE invites SET used_at = ?1, wrapped = x''
        WHERE id = ?2 AND (kind IN ('device', 'rekey') OR EXISTS (SELECT 1 FROM memberships WHERE space_id = ?3 AND user_id = ?4))`,
    ).bind(now, idHash, row.space_id, uid),
  ];
  const leave = row.kind === 'partner' ? input.leave : undefined;
  // With ids, nothing outside them may be live; without (older apps), a count.
  const leaveIds = leave?.ids ? JSON.stringify(leave.ids) : null;
  if (leave) {
    // Friendly answers first; the batch below checks the same atomically.
    const own = await c.env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM memberships WHERE space_id = ?1) AS members,
              (SELECT COUNT(*) FROM memberships WHERE space_id = ?1 AND user_id = ?2) AS mine,
              (SELECT COUNT(*) FROM records WHERE space_id = ?1 AND deleted = 0
                 AND (?3 IS NULL OR id NOT IN (SELECT value FROM json_each(?3)))) AS live`,
    )
      .bind(leave.space_id, uid, leaveIds)
      .first<{ members: number; mine: number; live: number }>();
    if (!own?.mine || own.members !== 1)
      throw new HttpError(409, 'not_alone', 'Someone else is in your space now.');
    if (leaveIds ? own.live > 0 : own.live > leave.records)
      throw new HttpError(
        409,
        'space_changed',
        'Your space has things this device hasn’t shown yet. Open Ours on your other devices so they sync, then try again.',
      );
  }
  if (row.kind === 'partner' && row.space_id) {
    // Space not full, and the joiner under their own space cap, checked
    // atomically. They take whichever role is free: the first member may have
    // left, and two people with one role would look like the same person.
    statements.unshift(
      c.env.DB.prepare(
        `INSERT INTO memberships (space_id, user_id, role, joined_at)
         SELECT ?1, ?2,
                CASE WHEN EXISTS (SELECT 1 FROM memberships WHERE space_id = ?1 AND role = 'a')
                     THEN 'b' ELSE 'a' END,
                ?3
          WHERE (SELECT COUNT(*) FROM memberships WHERE space_id = ?1) < 2
            AND (SELECT COUNT(*) FROM memberships WHERE user_id = ?2) < ?4`,
      ).bind(row.space_id, uid, now, num(c.env.MAX_SPACES_PER_USER, 3)),
    );
    // Someone joining with an existing account: their passkey unlock copies
    // (ADR 0015) hold keys without this space's, so they're set up again.
    statements.push(
      c.env.DB.prepare(
        'DELETE FROM key_unlocks WHERE user_id = ?1 AND EXISTS (SELECT 1 FROM memberships WHERE space_id = ?2 AND user_id = ?1)',
      ).bind(uid, row.space_id),
    );
  }
  if (leave && row.space_id) {
    const db = c.env.DB;
    statements.unshift(
      // Still alone in it, with nothing more in it than agreed: else abort.
      db
        .prepare(
          `INSERT INTO quota_guard (x) SELECT NULL WHERE
             (SELECT COUNT(*) FROM memberships WHERE space_id = ?1) != 1
             OR NOT EXISTS (SELECT 1 FROM memberships WHERE space_id = ?1 AND user_id = ?2)
             OR (SELECT COUNT(*) FROM records WHERE space_id = ?1 AND deleted = 0
                   AND (?4 IS NULL OR id NOT IN (SELECT value FROM json_each(?4))))
                > (CASE WHEN ?4 IS NULL THEN ?3 ELSE 0 END)`,
        )
        .bind(leave.space_id, uid, leave.records, leaveIds),
    );
    statements.push(
      // Joined, or nothing at all (a full space, too many spaces).
      db
        .prepare(
          'INSERT INTO quota_guard (x) SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE space_id = ?1 AND user_id = ?2)',
        )
        .bind(row.space_id, uid),
      ...leaveStatements(db, leave.space_id, uid),
    );
  }
  let results: D1Result[];
  try {
    results = await c.env.DB.batch(statements);
  } catch (err) {
    // The same request, sent twice at once: the other one joined.
    const done = await joined();
    if (done) return c.json({ ok: true, ...done });
    if (isQuotaAbort(err))
      throw new HttpError(
        409,
        'cannot_join',
        'This space is full, or yours changed. Nothing was changed: try again.',
      );
    throw err;
  }
  const insert = leave ? results[1] : results[0];
  if (row.kind === 'partner' && !insert?.meta.changes) {
    // Not added again if the same request, sent twice at once, already did it.
    const done = await joined();
    if (done) return c.json({ ok: true, ...done });
    throw new HttpError(
      409,
      'cannot_join',
      'This space is full, or you’re already in the most spaces allowed.',
    );
  }
  if (row.kind !== 'partner') return c.json({ ok: true, space_id: row.space_id, role: null });
  return c.json({ ok: true, space_id: row.space_id, role: (await joined())?.role ?? null });
});

/**
 * Lets go of a partner invite this account opened but didn't use ("Keep my
 * space"), so the inviter's link still works for the right person (review
 * 0007, I8). Only the claimer can, and only while it's unused.
 */
invites.post('/:id/release', async (c) => {
  const idHash = await hashToken(inviteId(c.req.param('id')));
  await c.env.DB.prepare(
    "UPDATE invites SET claimed_by = NULL WHERE id = ? AND claimed_by = ? AND kind = 'partner' AND used_at IS NULL",
  )
    .bind(idHash, c.var.user.id)
    .run();
  return c.json({ ok: true });
});

invites.delete('/:id', async (c) => {
  const idHash = await hashToken(inviteId(c.req.param('id')));
  await c.env.DB.prepare('DELETE FROM invites WHERE id = ? AND created_by = ?')
    .bind(idHash, c.var.user.id)
    .run();
  return c.json({ ok: true });
});
