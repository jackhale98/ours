// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Encrypted record sync (docs/adr/0004-sync-approach.md).
 *
 * Push: each envelope carries the rev it was based on. In one D1 batch
 * (a transaction) the space's sequence is advanced and every accepted record
 * is written with a new rev, conditional on its stored rev still matching.
 * Records that lost a race come back as conflicts with the current envelope.
 *
 * Scope enforcement is in the SQL, not just the route logic:
 * - every query is filtered by space membership;
 * - user-scope records are written only with owner_user_id = caller and are
 *   returned only to their owner;
 * - an existing record can only be overwritten in the same space, scope and
 *   owner (the upsert's WHERE clause).
 */
import { type Envelope, MAX_CIPHERTEXT_BYTES } from '@ours/core/schema';
import { PullQuery, PushRequest, type PushResult } from '@ours/core/sync';
import { Hono } from 'hono';
import { type AppEnv, requireAuth } from '../auth/session';
import { num } from '../env';
import { bytesOf, fromB64Url, toB64Url } from '../lib/crypto';
import { body, HttpError, query } from '../lib/http';
import { requireMember } from '../lib/members';
import { isQuotaAbort, recordCost, SPACE_BYTES_SQL } from '../lib/quota';
import { rateLimit } from '../lib/ratelimit';

interface Row {
  id: string;
  space_id: string;
  scope: 'space' | 'user';
  owner_user_id: string | null;
  key_version: number;
  nonce: ArrayBuffer;
  ciphertext: ArrayBuffer;
  deleted: number;
  rev: number;
  updated_at: number;
  updated_by: string;
}

/** Pages stop once this much ciphertext is included (always at least one record). */
const PULL_PAGE_BYTES = 4 * 1024 * 1024;

const COLUMNS =
  'id, space_id, scope, owner_user_id, key_version, nonce, ciphertext, deleted, rev, updated_at, updated_by';

export function toEnvelope(r: Row): Envelope {
  return {
    id: r.id,
    space_id: r.space_id,
    scope: r.scope,
    owner_user_id: r.owner_user_id,
    key_version: r.key_version,
    nonce: toB64Url(bytesOf(r.nonce)),
    ciphertext: toB64Url(bytesOf(r.ciphertext)),
    deleted: r.deleted === 1,
    rev: r.rev,
    updated_at: r.updated_at,
    updated_by: r.updated_by,
  };
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

export const sync = new Hono<AppEnv>();
sync.use('*', requireAuth);

sync.post('/push', async (c) => {
  const uid = c.var.user.id;
  const req = await body(c, PushRequest);
  await requireMember(c.env, req.space_id, uid);
  await rateLimit(c.env, `push:${uid}`, num(c.env.MAX_PUSHES_PER_MINUTE, 120), 60);

  const ids = req.items.map((i) => i.envelope.id);
  const existing = await c.env.DB.prepare(
    `SELECT ${COLUMNS} FROM records WHERE id IN (${ids.map(() => '?').join(',')})`,
  )
    .bind(...ids)
    .all<Row>();
  const byId = new Map(existing.results.map((r) => [r.id, r]));
  // Minimum key versions after a rotation (ADR 0013): old keys are decrypt-only.
  const floors = await c.env.DB.prepare(
    `SELECT (SELECT key_version FROM spaces WHERE id = ?1) AS space,
            (SELECT personal_key_version FROM users WHERE id = ?2) AS personal`,
  )
    .bind(req.space_id, uid)
    .first<{ space: number; personal: number }>();

  const results = new Map<string, PushResult>();
  const accepted: {
    item: (typeof req.items)[number];
    nonce: Uint8Array;
    ct: Uint8Array;
    oldBytes: number;
  }[] = [];

  for (const item of req.items) {
    const e = item.envelope;
    if (e.scope === 'user' && e.owner_user_id !== uid) {
      results.set(e.id, { status: 'rejected', id: e.id, reason: 'not_owner' });
      continue;
    }
    // Only the current version may be written: older ones are decrypt-only,
    // and a newer one isn't real until a rotation makes it current (review
    // 0005, H1), so keys a device made but never confirmed are never used.
    const floor = e.scope === 'user' ? (floors?.personal ?? 1) : (floors?.space ?? 1);
    if (e.key_version !== floor) {
      results.set(e.id, {
        status: 'rejected',
        id: e.id,
        reason: e.key_version < floor ? 'stale_key' : 'unknown_key',
      });
      continue;
    }
    const nonce = fromB64Url(e.nonce);
    const ct = fromB64Url(e.ciphertext);
    if (ct.length > MAX_CIPHERTEXT_BYTES) {
      results.set(e.id, { status: 'rejected', id: e.id, reason: 'too_large' });
      continue;
    }
    const cur = byId.get(e.id);
    if (cur) {
      // Never reveal or touch a record the caller can't see: other space,
      // another user's private record, or a different scope/owner.
      const visible =
        cur.space_id === req.space_id && (cur.scope === 'space' || cur.owner_user_id === uid);
      if (!visible || cur.scope !== e.scope || cur.owner_user_id !== e.owner_user_id) {
        results.set(e.id, { status: 'rejected', id: e.id, reason: 'not_allowed' });
        continue;
      }
      // Idempotent retry of a write that already landed.
      if (
        sameBytes(bytesOf(cur.nonce), nonce) &&
        sameBytes(bytesOf(cur.ciphertext), ct) &&
        cur.key_version === e.key_version &&
        (cur.deleted === 1) === e.deleted
      ) {
        results.set(e.id, { status: 'ok', id: e.id, rev: cur.rev });
        continue;
      }
      if (cur.rev !== item.base_rev) {
        results.set(e.id, { status: 'conflict', id: e.id, current: toEnvelope(cur) });
        continue;
      }
    }
    accepted.push({
      item,
      nonce,
      ct,
      oldBytes: cur ? recordCost(bytesOf(cur.nonce).length, bytesOf(cur.ciphertext).length) : 0,
    });
  }

  let seq = 0;
  if (accepted.length) {
    const space = await c.env.DB.prepare('SELECT bytes FROM spaces WHERE id = ?')
      .bind(req.space_id)
      .first<{ bytes: number }>();
    const delta = accepted.reduce(
      (n, a) => n + recordCost(a.nonce.length, a.ct.length) - a.oldBytes,
      0,
    );
    const maxBytes = num(c.env.MAX_SPACE_BYTES, 20 * 1024 * 1024);
    if ((space?.bytes ?? 0) + delta > maxBytes) {
      for (const a of accepted)
        results.set(a.item.envelope.id, {
          status: 'rejected',
          id: a.item.envelope.id,
          reason: 'quota',
        });
      accepted.length = 0;
    } else {
      const now = Date.now();
      const n = accepted.length;
      const statements = [
        c.env.DB.prepare('UPDATE spaces SET seq = seq + ?, bytes = bytes + ? WHERE id = ?').bind(
          n,
          delta,
          req.space_id,
        ),
        // Atomic quota check: if the new total is over, this insert fails and
        // the whole batch (including the writes below) rolls back. The key
        // versions checked above must also still be current: a rotation in
        // between aborts the batch too (review 0005, L1).
        c.env.DB.prepare(
          `INSERT INTO quota_guard (x) SELECT NULL
            WHERE (SELECT bytes FROM spaces WHERE id = ?1) > ?2
               OR (SELECT key_version FROM spaces WHERE id = ?1) IS NOT ?3
               OR (SELECT personal_key_version FROM users WHERE id = ?4) IS NOT ?5`,
        ).bind(req.space_id, maxBytes, floors?.space ?? 1, uid, floors?.personal ?? 1),
        ...accepted.map((a, k) => {
          const e = a.item.envelope;
          return c.env.DB.prepare(
            `INSERT INTO records (${COLUMNS})
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, (SELECT seq FROM spaces WHERE id = ?2) - ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
               key_version = excluded.key_version, nonce = excluded.nonce, ciphertext = excluded.ciphertext,
               deleted = excluded.deleted, rev = excluded.rev, updated_at = excluded.updated_at,
               updated_by = excluded.updated_by
             WHERE records.rev = ?12 AND records.space_id = excluded.space_id
               AND records.scope = excluded.scope AND records.owner_user_id IS excluded.owner_user_id`,
          ).bind(
            e.id,
            req.space_id,
            e.scope,
            e.owner_user_id,
            e.key_version,
            a.nonce,
            a.ct,
            e.deleted ? 1 : 0,
            n - 1 - k,
            now,
            uid,
            a.item.base_rev,
          );
        }),
        c.env.DB.prepare('SELECT seq FROM spaces WHERE id = ?').bind(req.space_id),
      ];
      let out: D1Result[] | null = null;
      try {
        out = await c.env.DB.batch(statements);
      } catch (err) {
        if (!isQuotaAbort(err)) throw err;
        const now = await c.env.DB.prepare(
          `SELECT (SELECT key_version FROM spaces WHERE id = ?1) AS space,
                  (SELECT personal_key_version FROM users WHERE id = ?2) AS personal`,
        )
          .bind(req.space_id, uid)
          .first<{ space: number; personal: number }>();
        if (now?.space !== floors?.space || now?.personal !== floors?.personal)
          throw new HttpError(503, 'keys_changed', 'Keys just changed. Try again.');
        // A concurrent push filled the space first; nothing was written.
        for (const a of accepted) {
          results.set(a.item.envelope.id, {
            status: 'rejected',
            id: a.item.envelope.id,
            reason: 'quota',
          });
        }
      }
      const lost: string[] = [];
      if (out) {
        seq = (out[out.length - 1]?.results[0] as { seq: number } | undefined)?.seq ?? 0;
        accepted.forEach((a, k) => {
          const id = a.item.envelope.id;
          if (out?.[k + 2]?.meta.changes)
            results.set(id, { status: 'ok', id, rev: seq - (n - 1 - k) });
          else lost.push(id);
        });
      }
      if (lost.length) {
        // Lost a race with another device: our delta over-counted, so
        // recompute the space's byte count (first, so that nothing after it
        // can leave the count wrong), and report the current versions.
        // Only records the caller may see: anything else that took the id in
        // the meantime is reported as not allowed, never shown.
        await c.env.DB.prepare(`UPDATE spaces SET bytes = ${SPACE_BYTES_SQL} WHERE id = ?`)
          .bind(req.space_id, req.space_id)
          .run();
        // Ids as one JSON value: D1 allows 100 bound parameters a query.
        const current = await c.env.DB.prepare(
          `SELECT ${COLUMNS} FROM records
            WHERE id IN (SELECT value FROM json_each(?1))
              AND space_id = ?2 AND (scope = 'space' OR owner_user_id = ?3)`,
        )
          .bind(JSON.stringify(lost), req.space_id, uid)
          .all<Row>();
        for (const id of lost) {
          const r = current.results.find((x) => x.id === id);
          results.set(
            id,
            r
              ? { status: 'conflict', id, current: toEnvelope(r) }
              : { status: 'rejected', id, reason: 'not_allowed' },
          );
        }
      }
    }
  }
  if (!seq) {
    seq =
      (
        await c.env.DB.prepare('SELECT seq FROM spaces WHERE id = ?')
          .bind(req.space_id)
          .first<{ seq: number }>()
      )?.seq ?? 0;
  }
  return c.json({ results: req.items.map((i) => results.get(i.envelope.id)), seq });
});

sync.get('/pull', async (c) => {
  const uid = c.var.user.id;
  const q = query(c, PullQuery);
  await requireMember(c.env, q.space_id, uid);
  const rows = await c.env.DB.prepare(
    `SELECT ${COLUMNS} FROM records
      WHERE space_id = ?1 AND rev > ?2 AND (scope = 'space' OR owner_user_id = ?3)
      ORDER BY rev LIMIT ?4`,
  )
    .bind(q.space_id, q.since, uid, q.limit + 1)
    .all<Row>();
  // Cap each page by size too, so a space full of large records stays pullable.
  const page: Row[] = [];
  let bytes = 0;
  for (const r of rows.results.slice(0, q.limit)) {
    const size = bytesOf(r.ciphertext).length;
    if (page.length && bytes + size > PULL_PAGE_BYTES) break;
    page.push(r);
    bytes += size;
  }
  const more = rows.results.length > page.length;
  return c.json({
    envelopes: page.map(toEnvelope),
    cursor: page.length ? (page[page.length - 1]?.rev ?? q.since) : q.since,
    more,
  });
});
