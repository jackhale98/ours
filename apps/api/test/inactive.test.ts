// SPDX-License-Identifier: AGPL-3.0-or-later
import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { inactiveAccounts } from '../src/lib/accounts';
import { type Email, setSender } from '../src/lib/email';
import { call, couple, outbox, signIn, uniqueEmail } from './helpers';

const DAY = 86_400_000;
const exists = async (id: string) =>
  !!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(id).first());
const age = (id: string, days: number) =>
  env.DB.prepare('UPDATE users SET last_active = ? WHERE id = ?')
    .bind(Date.now() - days * DAY, id)
    .run();

const deliver = async (_env: unknown, email: Email) => {
  outbox.push(email);
};
afterEach(() => setSender(deliver));

describe('inactive accounts', () => {
  it('deletes nobody whose warning could not be sent, and tries again', async () => {
    const people = [];
    for (let i = 0; i < 5; i++) people.push(await signIn(uniqueEmail('unwarned')));
    for (const p of people) await age(p.userId, 370);
    let tries = 0;
    setSender(async () => {
      tries++;
      throw new Error('email_failed_429');
    });
    // The email service is down: it gives up early, and no warning counts.
    expect(await inactiveAccounts(env)).toEqual({ warned: 0, deleted: 0 });
    expect(tries).toBe(3);
    expect(await inactiveAccounts(env, Date.now() + 31 * DAY)).toEqual({ warned: 0, deleted: 0 });
    for (const p of people) expect(await exists(p.userId)).toBe(true);
    // Back up: everyone is warned, and has the full month from then.
    setSender(deliver);
    const later = Date.now() + 32 * DAY;
    const mails = outbox.length;
    expect((await inactiveAccounts(env, later)).warned).toBe(5);
    expect(
      outbox
        .slice(mails)
        .map((m) => m.to)
        .sort(),
    ).toEqual(people.map((p) => p.email).sort());
    await inactiveAccounts(env, later + 29 * DAY);
    for (const p of people) expect(await exists(p.userId)).toBe(true);
    await inactiveAccounts(env, later + 31 * DAY);
    for (const p of people) expect(await exists(p.userId)).toBe(false);
  });

  it('warns after a year, then deletes a month later', async () => {
    const email = uniqueEmail('idle');
    const u = await signIn(email);
    await age(u.userId, 370);
    const mails = outbox.length;
    await inactiveAccounts(env);
    expect(
      outbox.slice(mails).some((m) => m.to === email && /deleted in 30 days/.test(m.subject)),
    ).toBe(true);
    // Not yet: the grace period has not passed.
    await inactiveAccounts(env, Date.now() + 10 * DAY);
    expect(await exists(u.userId)).toBe(true);
    await inactiveAccounts(env, Date.now() + 31 * DAY);
    expect(await exists(u.userId)).toBe(false);
  });

  it('keeps anyone who comes back after the warning', async () => {
    const email = uniqueEmail('back');
    const u = await signIn(email);
    await age(u.userId, 370);
    await inactiveAccounts(env);
    // They sign in again.
    await signIn(email);
    await inactiveAccounts(env, Date.now() + 31 * DAY);
    expect(await exists(u.userId)).toBe(true);
    const row = await env.DB.prepare('SELECT inactive_warned_at FROM users WHERE id = ?')
      .bind(u.userId)
      .first<{ inactive_warned_at: number | null }>();
    expect(row?.inactive_warned_at).toBeNull();
  });

  it('leaves active people alone, and the partner keeps shared plans', async () => {
    const { sam, alex, spaceId } = await couple();
    await age(sam.userId, 370);
    await inactiveAccounts(env);
    await inactiveAccounts(env, Date.now() + 31 * DAY);
    expect(await exists(sam.userId)).toBe(false);
    expect(await exists(alex.userId)).toBe(true);
    const me = await call('/me', { token: alex.token });
    expect(me.json.spaces.map((s: { space_id: string }) => s.space_id)).toContain(spaceId);
  });
});
