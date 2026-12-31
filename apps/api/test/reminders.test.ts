// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reminders people can rely on (ADR 0018): delivery to every device, retries,
 * and lists kept right by either person's devices.
 */
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from '../src/app';
import { remindersRunning, sendDue } from '../src/push/send';
import { b64, call, couple, envelope, randomB64, signIn } from './helpers';

const MIN = 60_000;
const DAY = 86_400_000;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM reminders'),
    env.DB.prepare('DELETE FROM job_runs'),
  ]);
});
afterEach(() => vi.unstubAllGlobals());

async function subscribe(token: string) {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const sub = {
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomB64(12)}`,
    p256dh: b64(
      new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer),
    ),
    auth: randomB64(16),
  };
  const res = await call('/push/subscription', { token, method: 'PUT', body: sub });
  expect(res.status).toBe(200);
  return sub.endpoint;
}

/** Plays the push services: `answer` gives each request's status. */
function pushServices(answer: (url: string) => number | Promise<number>, headers = {}) {
  const sent: { url: string; ttl: number; signal: boolean }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    sent.push({
      url,
      ttl: Number(new Headers(init.headers).get('TTL')),
      signal: !!init.signal,
    });
    return new Response(null, { status: await answer(url), headers });
  });
  return { sent, to: (url: string) => sent.filter((s) => s.url === url).length };
}

const payload = () => ({ nonce: randomB64(24), ciphertext: randomB64(100) });
const tag = () => randomB64(16);
const item = (fire_at: number, uid = tag(), expires_at = fire_at + 60 * MIN) => ({
  uid,
  fire_at,
  expires_at,
  payload: payload(),
});
type Item = Omit<ReturnType<typeof item>, 'payload'> & { payload?: ReturnType<typeof payload> };
const list = (
  items: Item[],
  to: 'me' | 'partner' = 'me',
  name: 'private' | 'shared' = 'shared',
  digest = tag(),
) => ({ to, list: name, digest, key_version: 1, items });
const clock = () => ({ key_version: 1, payload: payload() });

const put = (token: string, space_id: string, lists: unknown[], extra = {}) =>
  call('/push/reminders', {
    token,
    method: 'PUT',
    body: { space_id, cursor: 1_000_000, lists, ...extra },
  });
const status = async (token: string, spaceId: string) =>
  (await call(`/push/reminders?space_id=${spaceId}`, { token })).json;
const waiting = async (userId: string) =>
  (
    await env.DB.prepare(
      "SELECT uid, fire_at FROM reminders WHERE target_user_id = ? AND kind = 'reminder' AND done_at IS NULL ORDER BY fire_at",
    )
      .bind(userId)
      .all<{ uid: string; fire_at: number }>()
  ).results.map((r) => r.uid);

describe('delivery', () => {
  it('tries a device that couldn’t be reached again, without repeating it on the others', async () => {
    const { sam, spaceId } = await couple();
    const laptop = await subscribe(sam.token);
    const phone = await subscribe((await signIn(sam.email)).token);
    const now = Date.now();
    await put(sam.token, spaceId, [list([item(now + 1000)])]);
    let phoneUp = false;
    const net = pushServices((url) => (url === phone && !phoneUp ? 503 : 201));
    await sendDue(env, now + 2000);
    expect([net.to(laptop), net.to(phone)]).toEqual([1, 1]);
    phoneUp = true;
    await sendDue(env, now + 2000 + MIN);
    expect([net.to(laptop), net.to(phone)]).toEqual([1, 2]);
    // And then it's done.
    await sendDue(env, now + 2000 + 5 * MIN);
    expect(net.sent).toHaveLength(3);
  });

  it('tries again a minute later, less often after that, for as long as it’s any use', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    await put(sam.token, spaceId, [list([item(now + 1000, tag(), now + 180 * MIN)])]);
    const tries: number[] = [];
    let t = 0;
    pushServices(() => {
      tries.push(t);
      return 503;
    });
    for (t = 0; t < 200; t++) await sendDue(env, now + 2000 + t * MIN);
    expect(tries).toEqual([0, 1, 2, 4, 7, 12, 22, 37, 67, 127]);
    expect(await waiting(sam.userId)).toEqual([]);
  });

  it('waits as long as a push service asks, within reason', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    await put(sam.token, spaceId, [list([item(now + 1000)])]);
    const net = pushServices(() => 429, { 'Retry-After': '300' });
    for (const t of [0, 1, 2, 3, 4]) await sendDue(env, now + 2000 + t * MIN);
    expect(net.sent).toHaveLength(1);
    await sendDue(env, now + 2000 + 5 * MIN);
    expect(net.sent).toHaveLength(2);
  });

  it('is good until the plan starts: the push service holds it for a phone that’s off', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    await put(sam.token, spaceId, [list([item(now + 1000, tag(), now + DAY)])]);
    const net = pushServices(() => 201);
    // The cron was stopped for three hours, too.
    await sendDue(env, now + 180 * MIN);
    expect(net.sent).toHaveLength(1);
    expect(net.sent[0]?.ttl).toBe((DAY - 180 * MIN) / 1000);
  });

  it('a slow push service doesn’t hold up anyone else, and isn’t waited for forever', async () => {
    const a = await couple();
    const b = await couple();
    const slow = await subscribe(a.sam.token);
    const other = await subscribe(b.sam.token);
    const now = Date.now();
    await put(a.sam.token, a.spaceId, [list([item(now + 1000)])]);
    await put(b.sam.token, b.spaceId, [list([item(now + 1500)])]);
    let release = () => {};
    const stuck = new Promise<void>((r) => {
      release = r;
    });
    const net = pushServices(async (url) => {
      if (url === slow) await stuck;
      return 201;
    });
    const run = sendDue(env, now + 2000);
    await vi.waitFor(() => expect(net.to(other)).toBe(1));
    expect(net.sent.every((s) => s.signal)).toBe(true);
    release();
    await run;
  });

  it('one person’s trouble doesn’t stop the others', async () => {
    const a = await couple();
    const b = await couple();
    await subscribe(a.sam.token);
    const other = await subscribe(b.sam.token);
    // Keys no browser could have made.
    await env.DB.prepare('UPDATE push_subs SET p256dh = ? WHERE user_id = ?')
      .bind(randomB64(65), a.sam.userId)
      .run();
    const now = Date.now();
    await put(a.sam.token, a.spaceId, [list([item(now + 1000)])]);
    await put(b.sam.token, b.spaceId, [list([item(now + 1500)])]);
    const net = pushServices(() => 201);
    await sendDue(env, now + 2000);
    expect(net.to(other)).toBe(1);
  });

  it('waits for a phone whose subscription went missing, and goes out once it’s back', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    await put(sam.token, spaceId, [list([item(now + 1000)])]);
    pushServices(() => 410);
    await sendDue(env, now + 2000);
    expect((await call('/push/config', { token: sam.token })).json.subscribed).toBe(false);
    expect((await status(sam.token, spaceId)).wanted).toBe(true);
    const back = await subscribe(sam.token);
    const net = pushServices(() => 201);
    await sendDue(env, now + 2000 + MIN);
    expect(net.to(back)).toBe(1);
  });

  it('says a subscription the push service turns away isn’t one, so the app makes another', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    await put(sam.token, spaceId, [list([item(now + 1000)])]);
    pushServices(() => 403);
    await sendDue(env, now + 2000);
    expect((await call('/push/config', { token: sam.token })).json.subscribed).toBe(false);
    const fresh = await subscribe(sam.token);
    expect((await call('/push/config', { token: sam.token })).json.subscribed).toBe(true);
    const net = pushServices(() => 201);
    await sendDue(env, now + 2000 + MIN);
    expect(net.to(fresh)).toBe(1);
  });

  it('a partner notification that couldn’t be sent is tried again', async () => {
    const { sam, alex, spaceId } = await couple();
    await subscribe(alex.token);
    const busy = pushServices(() => 503);
    const res = await call('/push/notify', {
      token: sam.token,
      body: { space_id: spaceId, key_version: 1, to: 'partner', payload: payload() },
    });
    expect(res.json).toEqual({ queued: 1, deferred: 0 });
    await vi.waitFor(() => expect(busy.sent).toHaveLength(1));
    await vi.waitFor(async () => {
      const row = await env.DB.prepare('SELECT claimed_at FROM reminders WHERE target_user_id = ?')
        .bind(alex.userId)
        .first<{ claimed_at: number | null }>();
      expect(row).toEqual({ claimed_at: null });
    });
    const net = pushServices(() => 201);
    await sendDue(env, Date.now() + 1.5 * MIN);
    expect(net.sent).toHaveLength(1);
    await sendDue(env, Date.now() + 10 * MIN);
    expect(net.sent).toHaveLength(1);
  });

  it('keeps nothing for a partner who doesn’t use notifications', async () => {
    const { sam, alex, spaceId } = await couple();
    await call('/push/notify', {
      token: sam.token,
      body: { space_id: spaceId, key_version: 1, to: 'partner', payload: payload() },
    });
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM reminders WHERE target_user_id = ?')
      .bind(alex.userId)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it('a test says whether it went', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const test = () =>
      call('/push/notify', {
        token: sam.token,
        body: { space_id: spaceId, key_version: 1, to: 'me', payload: payload() },
      });
    pushServices(() => 503);
    expect((await test()).json).toMatchObject({ queued: 0, failed: true });
    pushServices(() => 201);
    expect((await test()).json).toMatchObject({ queued: 1, failed: false });
  });
});

describe('lists', () => {
  it('adds what’s new, removes what’s gone, and leaves the rest alone', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    const [a, b, c] = [item(now + 10 * MIN), item(now + 20 * MIN), item(now + 30 * MIN)];
    await put(sam.token, spaceId, [list([a, b])]);
    const ids = async () =>
      (
        await env.DB.prepare('SELECT id, uid FROM reminders WHERE target_user_id = ?')
          .bind(sam.userId)
          .all<{ id: string; uid: string }>()
      ).results;
    const before = await ids();
    const digest = tag();
    expect((await put(sam.token, spaceId, [list([b, c], 'me', 'shared', digest)])).status).toBe(
      200,
    );
    expect(await waiting(sam.userId)).toEqual([b.uid, c.uid]);
    const kept = (rows: { id: string; uid: string }[]) => rows.find((r) => r.uid === b.uid)?.id;
    expect(kept(await ids())).toBe(kept(before));
    expect((await status(sam.token, spaceId)).mine).toEqual({ private: null, shared: digest });
  });

  it('one that was sent doesn’t come back, and its text is gone', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    const a = item(now + 500);
    await put(sam.token, spaceId, [list([a])]);
    const net = pushServices(() => 201);
    await sendDue(env, now + 1000);
    const row = await env.DB.prepare('SELECT length(payload) AS bytes FROM reminders WHERE uid = ?')
      .bind(a.uid)
      .first<{ bytes: number }>();
    expect(row?.bytes).toBe(0);
    // Uploaded once more a moment later, by a device with a slow clock.
    await put(sam.token, spaceId, [list([a, item(now + DAY)])]);
    await sendDue(env, now + MIN);
    expect(net.sent).toHaveLength(1);
    // Forgotten after a day.
    await cleanup(env, now + 2 * DAY);
    const gone = await env.DB.prepare('SELECT 1 FROM reminders WHERE uid = ?').bind(a.uid).first();
    expect(gone).toBeNull();
  });

  it('one whose time passed on the way here still goes out; older ones don’t', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    const justNow = item(now - 30_000);
    await put(sam.token, spaceId, [list([justNow, item(now - 10 * MIN)])]);
    expect(await waiting(sam.userId)).toEqual([justNow.uid]);
  });

  it('one that’s due and waiting for another try stays while its plan does', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    const a = item(now + 500);
    await put(sam.token, spaceId, [list([a])]);
    pushServices(() => 503);
    await sendDue(env, now + 1000);
    const { payload: _, ...past } = a;
    await put(sam.token, spaceId, [list([past])]);
    expect(await waiting(sam.userId)).toEqual([a.uid]);
    // The plan was deleted: no longer.
    await put(sam.token, spaceId, [list([])]);
    expect(await waiting(sam.userId)).toEqual([]);
  });

  it('either person’s device keeps the shared list right, and only that one', async () => {
    const { sam, alex, spaceId } = await couple();
    const now = Date.now();
    const old = item(now + 10 * MIN);
    // Not before Alex's own app has said it keeps lists.
    expect((await status(sam.token, spaceId)).partner).toBeNull();
    expect((await put(sam.token, spaceId, [list([old], 'partner')])).json.error).toBe('not_wanted');
    await subscribe(alex.token);
    const mine = item(now + 15 * MIN);
    const c = clock();
    const res = await put(
      alex.token,
      spaceId,
      [list([mine], 'me', 'private'), list([old], 'me', 'shared')],
      { clock: c },
    );
    expect(res.status).toBe(200);
    const seen = (await status(sam.token, spaceId)).partner;
    expect(seen.clock).toEqual({ key_version: 1, ...c.payload });
    // Sam moves the plan while Alex's app is closed.
    const moved = item(now + 5 * MIN);
    const digest = tag();
    expect(
      (await put(sam.token, spaceId, [list([moved], 'partner', 'shared', digest)])).status,
    ).toBe(200);
    expect(await waiting(alex.userId)).toEqual([moved.uid, mine.uid]);
    expect((await status(alex.token, spaceId)).mine.shared).toBe(digest);
    // Never the private list.
    expect((await put(sam.token, spaceId, [list([], 'partner', 'private')])).status).toBe(422);
    // It's Alex who's reminded.
    expect(await waiting(sam.userId)).toEqual([]);
    const phone = pushServices(() => 201);
    await sendDue(env, now + 6 * MIN);
    expect(phone.sent).toHaveLength(1);
  });

  it('a device that hasn’t seen every change is turned away', async () => {
    const { sam, alex, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    const right = item(now + 10 * MIN);
    await put(sam.token, spaceId, [list([right]), list([], 'me', 'private')]);
    const pushed = await call('/sync/push', {
      token: alex.token,
      body: { space_id: spaceId, items: [{ envelope: envelope(spaceId), base_rev: 0 }] },
    });
    const rev = pushed.json.results[0].rev as number;
    const stale = await put(sam.token, spaceId, [list([])], { cursor: rev - 1 });
    expect(stale.json.error).toBe('behind');
    expect(await waiting(sam.userId)).toEqual([right.uid]);
    expect((await put(sam.token, spaceId, [list([])], { cursor: rev })).status).toBe(200);
    // A private record of Alex's says nothing about what Sam has seen.
    const own = await call('/sync/push', {
      token: alex.token,
      body: {
        space_id: spaceId,
        items: [
          { envelope: envelope(spaceId, { scope: 'user', owner: alex.userId }), base_rev: 0 },
        ],
      },
    });
    expect(own.json.results[0].status).toBe('ok');
    expect(
      (await put(sam.token, spaceId, [list([]), list([], 'me', 'private')], { cursor: rev }))
        .status,
    ).toBe(200);
  });

  it('refuses times that make no sense', async () => {
    const { sam, spaceId } = await couple();
    const now = Date.now();
    for (const bad of [
      item(now + 63 * DAY),
      item(now + DAY, tag(), now + DAY),
      item(now + DAY, tag(), now + 9 * DAY),
    ])
      expect((await put(sam.token, spaceId, [list([bad])])).status).toBe(422);
    expect((await put(sam.token, spaceId, [list([item(now + 60 * DAY)])])).status).toBe(200);
  });

  it('holds 300 reminders', async () => {
    const { sam, spaceId } = await couple();
    const now = Date.now();
    const many = (n: number) => Array.from({ length: n }, (_, i) => item(now + (i + 1) * MIN));
    expect((await put(sam.token, spaceId, [list(many(300))])).status).toBe(200);
    expect(await waiting(sam.userId)).toHaveLength(300);
    expect((await put(sam.token, spaceId, [list(many(301))])).status).toBe(422);
  });

  it('an older version of the app replaces it all, and a newer one takes over again', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const now = Date.now();
    await put(sam.token, spaceId, [list([item(now + DAY)]), list([], 'me', 'private')]);
    await call('/push/reminders', {
      token: sam.token,
      method: 'PUT',
      body: {
        space_id: spaceId,
        items: [{ fire_at: now + 2 * DAY, key_version: 1, payload: payload() }],
      },
    });
    expect(await waiting(sam.userId)).toEqual([null]);
    expect((await status(sam.token, spaceId)).mine).toEqual({ private: null, shared: null });
    const a = item(now + DAY);
    await put(sam.token, spaceId, [list([a]), list([], 'me', 'private')]);
    expect(await waiting(sam.userId)).toEqual([a.uid]);
  });

  it('turning notifications off everywhere removes them; on one device, it doesn’t', async () => {
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    const phone = await signIn(sam.email);
    await subscribe(phone.token);
    await put(sam.token, spaceId, [list([item(Date.now() + DAY)])]);
    await call('/push/subscription', { token: sam.token, method: 'DELETE' });
    expect(await waiting(sam.userId)).toHaveLength(1);
    await call('/push/subscription', { token: phone.token, method: 'DELETE' });
    expect(await waiting(sam.userId)).toHaveLength(0);
    expect(await status(sam.token, spaceId)).toMatchObject({
      wanted: false,
      mine: { shared: null },
    });
  });

  it('when a partner leaves, nothing they uploaded is taken as still there', async () => {
    const { sam, alex, spaceId } = await couple();
    await subscribe(alex.token);
    await put(alex.token, spaceId, [list([], 'me', 'private')], { clock: clock() });
    await put(sam.token, spaceId, [list([item(Date.now() + DAY)], 'partner')]);
    await call(`/spaces/${spaceId}/membership`, { token: sam.token, method: 'DELETE' });
    expect((await status(alex.token, spaceId)).mine).toEqual({ private: null, shared: null });
  });

  it('is for members only', async () => {
    const { spaceId } = await couple();
    const other = await couple();
    expect(
      (await call(`/push/reminders?space_id=${spaceId}`, { token: other.sam.token })).status,
    ).toBe(404);
    expect((await put(other.sam.token, spaceId, [list([])])).status).toBe(404);
  });
});

describe('noticing when reminders stop', () => {
  it('is fine before the first run, and while runs finish', async () => {
    expect((await call('/health/reminders')).status).toBe(200);
    await sendDue(env, Date.now());
    expect((await call('/health/reminders')).status).toBe(200);
  });

  it('says so when the last run is too long ago, or one was never tried', async () => {
    const now = Date.now();
    await sendDue(env, now);
    expect(await remindersRunning(env, now + 4 * MIN)).toBe(true);
    expect(await remindersRunning(env, now + 6 * MIN)).toBe(false);
    const { sam, spaceId } = await couple();
    await subscribe(sam.token);
    await put(sam.token, spaceId, [list([item(now + 1000)])]);
    await env.DB.prepare('DELETE FROM job_runs').run();
    expect(await remindersRunning(env, now + 5 * MIN)).toBe(true);
    expect(await remindersRunning(env, now + 12 * MIN)).toBe(false);
  });

  it('answers a monitor with 503, and the app with running: false', async () => {
    await env.DB.prepare("INSERT INTO job_runs (name, ran_at) VALUES ('reminders', 1)").run();
    expect(await call('/health/reminders')).toMatchObject({ status: 503, json: { ok: false } });
    const { sam } = await couple();
    expect((await call('/push/config', { token: sam.token })).json.running).toBe(false);
  });
});
