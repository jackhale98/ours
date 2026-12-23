// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What one device does when things go wrong: answers that never arrive, a
 * reload halfway through setup, two windows at once, changes the server
 * refuses, a session that ends, and signing out.
 */
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { API, allowSignIns, newPage, recoveryPhrase, signUp } from './helpers';

/** Reads a store of the app's database, as stored. */
async function stored(page: Page, store: 'kv' | 'envelopes' | 'outbox') {
  return page.evaluate(async (name) => {
    const db = await new Promise<IDBDatabase>((done, fail) => {
      const r = indexedDB.open('ours');
      r.onsuccess = () => done(r.result);
      r.onerror = () => fail(r.error);
    });
    const s = db.transaction(name).objectStore(name);
    const get = <T>(r: IDBRequest<T>) =>
      new Promise<T>((done) => {
        r.onsuccess = () => done(r.result);
      });
    const [keys, values] = [await get(s.getAllKeys()), await get(s.getAll())];
    db.close();
    return Object.fromEntries(keys.map((k, i) => [String(k), values[i]])) as Record<
      string,
      // biome-ignore lint/suspicious/noExplicitAny: whatever the app stored
      any
    >;
  }, store);
}

async function addPlan(page: Page, text: string) {
  await page.keyboard.press('n');
  await page.getByRole('textbox', { name: 'What’s the plan?' }).fill(text);
  await page.getByRole('button', { name: /Add plan|Send to/ }).click();
}

const status = (page: Page) => page.locator('.rail .demo');
const banner = (page: Page) => page.locator('.keybanner');
const home = (page: Page) => page.getByRole('heading', { name: 'This week', exact: true });

test.describe.configure({ mode: 'serial' });

const email = `robin-${Date.now()}@example.com`;
let robin: Page;
let context: BrowserContext;
let words: string[] = [];
let invite = '';

test.beforeAll(async ({ browser }) => {
  allowSignIns();
  robin = await newPage(browser);
  context = robin.context();
});
test.afterAll(async () => {
  await context?.close();
});

test('creating a space works when the answer is lost, and makes only one', async () => {
  await robin.goto('/#start');
  await signUp(robin, email);
  await robin.route(`${API}/spaces`, async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  });
  await robin.getByRole('textbox', { name: 'Your first name' }).fill('Robin');
  await robin.getByRole('button', { name: 'Create our space' }).click();
  await expect(robin.getByRole('alert')).toContainText('You seem to be offline');
  await robin.unroute(`${API}/spaces`);
  await robin.getByRole('button', { name: 'Create our space' }).click();
  await expect(robin.getByRole('heading', { name: 'Save your recovery phrase' })).toBeVisible();
  expect((await stored(robin, 'kv')).me.spaces).toHaveLength(1);
});

test('the recovery phrase is asked for after a reload, and until it’s saved', async () => {
  // Reloading, even at another address, comes back to it.
  await robin.evaluate(() => history.replaceState(null, '', '/#plan'));
  await robin.reload();
  await expect(robin.getByRole('heading', { name: 'Save your recovery phrase' })).toBeVisible();
  // Leaving is possible, and a banner stays.
  await robin.locator('.rail').getByRole('link', { name: 'Plan', exact: true }).click();
  await expect(home(robin)).toBeVisible();
  await expect(banner(robin)).toContainText('You haven’t saved a recovery phrase');
  await robin.reload();
  await expect(home(robin)).toBeVisible();
  await robin.getByRole('button', { name: 'Save it now' }).click();
  words = await recoveryPhrase(robin);
  await expect(home(robin)).toBeVisible();
  await expect(banner(robin)).toHaveCount(0);
  await robin.reload();
  await expect(home(robin)).toBeVisible();
  await expect(banner(robin)).toHaveCount(0);
});

test('joining works when the answer is lost, and a used invite says so', async ({ browser }) => {
  await robin.goto('/#settings/together');
  await robin.getByRole('button', { name: 'Make an invite link' }).click();
  invite = (await robin.locator('.url code').textContent()) ?? '';
  const jules = await newPage(browser);
  await jules.goto(invite);
  await signUp(jules, `jules-${Date.now()}@example.com`);
  await jules.route('**/invites/*/accept', async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  });
  // The app also asks whether it happened; that answer is lost too.
  await jules.getByRole('textbox', { name: 'Your first name' }).fill('Jules');
  await jules.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(jules.getByRole('alert')).toContainText('You seem to be offline');
  await jules.unroute('**/invites/*/accept');
  await jules.getByRole('button', { name: 'Join', exact: true }).click();
  await recoveryPhrase(jules);
  // Named, not "your partner": the shared settings arrived.
  await expect(jules.getByText('Look at Robin’s phone.')).toBeVisible();
  expect((await stored(jules, 'kv')).me.spaces).toHaveLength(1);
  await jules.context().close();

  // Someone else opens the same link: why it fails, and what else they can do.
  const kai = await newPage(browser);
  await kai.goto(invite);
  await signUp(kai, `kai-${Date.now()}@example.com`);
  await kai.getByRole('textbox', { name: 'Your first name' }).fill('Kai');
  await kai.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(kai.getByRole('alert')).toContainText('was used');
  await kai.getByRole('button', { name: 'Start our own space instead' }).click();
  await expect(kai.getByRole('heading', { name: 'Set up your space' })).toBeVisible();
  await kai.getByRole('button', { name: 'Use a different account' }).click();
  await expect(kai.getByRole('heading', { name: /The shared planner/ })).toBeVisible();
  await kai.context().close();
});

test('opens with what’s on the device when the network never answers', async () => {
  await robin.goto('/#plan');
  await addPlan(robin, 'Swimming tomorrow 8am');
  await expect(status(robin)).toHaveText('Synced');
  await robin.route(`${API}/**`, () => {});
  await robin.reload();
  await expect(robin.getByRole('button', { name: /Swimming/ }).first()).toBeVisible({
    timeout: 5000,
  });
  await robin.unroute(`${API}/**`);
});

test('two windows keep each other’s changes, even when one is behind', async () => {
  await robin.goto('/#settings/together');
  await robin.reload();
  const second = await context.newPage();
  // This window never hears from the other one.
  await second.addInitScript(() => {
    // biome-ignore lint/suspicious/noExplicitAny: taken away for the test
    (window as any).BroadcastChannel = undefined;
  });
  await second.goto('/#settings/together');
  await expect(second.getByRole('textbox', { name: 'First name' })).toHaveValue('Robin');
  await expect(second.getByRole('button', { name: 'Monday' })).toBeVisible();

  await robin.getByRole('textbox', { name: 'First name' }).fill('Robyn');
  await robin.getByRole('button', { name: 'Save name' }).click();
  await expect(status(robin)).toHaveText('Synced');
  // Still showing the old name, it changes something else in the same record.
  const other =
    (await second.getByRole('button', { name: 'Monday' }).getAttribute('aria-pressed')) === 'true'
      ? 'Sunday'
      : 'Monday';
  await second.getByRole('button', { name: other }).click();
  await expect(status(second)).toHaveText('Synced');
  await robin.reload();
  await expect(robin.getByRole('textbox', { name: 'First name' })).toHaveValue('Robyn');
  await expect(robin.getByRole('button', { name: other })).toHaveAttribute('aria-pressed', 'true');
  await second.close();

  // And one that hears shows the change at once, without the server.
  const third = await context.newPage();
  await third.goto('/#plan');
  await expect(third.getByRole('button', { name: /Swimming/ }).first()).toBeVisible();
  await context.route(`${API}/**`, (route) => route.abort());
  await robin.goto('/#plan');
  await addPlan(robin, 'Pottery tomorrow 6pm');
  await expect(third.getByRole('button', { name: /Pottery/ }).first()).toBeVisible();
  await context.unroute(`${API}/**`);
  await third.close();
});

test('a change the server refuses is kept, explained, and doesn’t block the rest', async () => {
  await robin.goto('/#plan');
  await robin.reload();
  await expect(status(robin)).toHaveText('Synced');
  // Two changes wait; the server chokes on any request with the first in it.
  let offline = true;
  let bad = '';
  await robin.route('**/sync/push', async (route) => {
    const { items } = route.request().postDataJSON() as { items: { envelope: { id: string } }[] };
    if (offline) await route.abort();
    else if (items.some((i) => i.envelope.id === bad))
      await route.fulfill({
        status: 422,
        headers: { 'access-control-allow-origin': 'http://localhost:4174' },
        json: { error: 'invalid', message: 'Invalid request' },
      });
    else await route.continue();
  });
  await addPlan(robin, 'Choir tomorrow 5pm');
  await expect.poll(async () => Object.keys(await stored(robin, 'outbox')).length).toBe(1);
  bad = Object.keys(await stored(robin, 'outbox'))[0] ?? '';
  await addPlan(robin, 'Bakery tomorrow 9am');
  await expect.poll(async () => Object.keys(await stored(robin, 'outbox')).length).toBe(2);
  offline = false;
  await robin.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(status(robin)).toHaveText('Not all synced');
  await expect(banner(robin)).toContainText('The server didn’t accept the plan “Choir”');
  await expect.poll(async () => Object.keys(await stored(robin, 'outbox'))).toEqual([bad]);
  // Both are still on this device.
  await expect(robin.getByRole('button', { name: /Choir/ }).first()).toBeVisible();
  await robin.unroute('**/sync/push');
  await banner(robin).getByRole('button', { name: 'Try again' }).click();
  await expect(banner(robin)).toHaveCount(0);
  await expect(status(robin)).toHaveText('Synced');
  expect(Object.keys(await stored(robin, 'outbox'))).toHaveLength(0);
});

test('a session that ends takes the keys and keeps unsent changes for the same person', async () => {
  await robin.route('**/sync/push', (route) => route.abort());
  await addPlan(robin, 'Cinema tomorrow 8pm');
  await expect.poll(async () => Object.keys(await stored(robin, 'outbox')).length).toBe(1);
  // Removed from another device.
  const { token } = (await stored(robin, 'kv')).session as { token: string };
  await robin.request.post(`${API}/auth/logout`, {
    headers: { Authorization: `Bearer ${token}` },
    data: {},
  });
  await robin.unroute('**/sync/push');
  await robin.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(
    robin.getByRole('heading', { name: 'You were signed out on this device' }),
  ).toBeVisible();
  await expect(robin.getByText('One change was never sent.')).toBeVisible();
  // No keys, no session, nothing readable; only the sealed change is left.
  expect(Object.keys(await stored(robin, 'kv'))).toEqual(['kept']);
  expect(Object.keys(await stored(robin, 'outbox'))).toHaveLength(1);
  expect(Object.keys(await stored(robin, 'envelopes'))).toHaveLength(0);
  expect(JSON.stringify(await robin.evaluate(() => ({ ...localStorage })))).not.toContain('Cinema');

  await signUp(robin, email);
  await robin.getByRole('textbox', { name: 'Recovery phrase' }).fill(words.join(' '));
  await robin.getByRole('button', { name: 'Unlock', exact: true }).click();
  await robin.getByRole('button', { name: 'Go to this week' }).click();
  await expect(robin.getByRole('button', { name: /Cinema/ }).first()).toBeVisible();
  await expect(status(robin)).toHaveText('Synced');
  expect(Object.keys(await stored(robin, 'outbox'))).toHaveLength(0);
});

test('signing out empties the device at once, in every window', async () => {
  await robin.goto('/#checkin');
  await robin.getByRole('textbox', { name: /^Note for/ }).fill('Worried about the move');
  const second = await context.newPage();
  await second.goto('/#plan');
  await expect(second.getByRole('button', { name: /Cinema/ }).first()).toBeVisible();

  await robin.goto('/#settings/account');
  await robin.getByRole('button', { name: 'Sign out' }).click();
  await robin.getByRole('button', { name: 'Tap again to sign out' }).click();
  const landing = (p: Page) => p.getByRole('heading', { name: /The shared planner/ });
  await expect(landing(robin)).toBeVisible({ timeout: 7000 });
  await expect(landing(second)).toBeVisible({ timeout: 7000 });

  for (const store of ['kv', 'envelopes', 'outbox'] as const)
    expect(Object.keys(await stored(robin, store))).toHaveLength(0);
  // The demo afterwards is the demo, and nothing of theirs was kept for it.
  await robin.goto('/#demo');
  await expect(home(robin)).toBeVisible();
  await expect(robin.getByRole('button', { name: /Cinema|Swimming|Pottery/ })).toHaveCount(0);
  const kept = await robin.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
  );
  expect(kept).not.toMatch(/Cinema|Swimming|Worried|Robyn/);
  await second.close();
});
