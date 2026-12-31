// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reminders people can rely on (ADR 0018), on two devices against a real API:
 * they follow a plan the partner changes while this phone's app is closed,
 * reach the server before the app says "Synced", arrive and open, and a
 * subscription that went missing is repaired, or the app says so.
 */
import { expect, type Page, test } from '@playwright/test';
import {
  API,
  allowSignIns,
  fakePushManager,
  newPage,
  openWebPush,
  pairUp,
  sql,
  unb64,
} from './helpers';

test.use({ actionTimeout: 10_000 });
test.beforeAll(allowSignIns);

const synced = (page: Page) =>
  expect(page.locator('.rail .demo')).toHaveText('Synced', { timeout: 15_000 });

/** Upcoming reminders for plans both can see, as the server holds them. */
const waiting = (email: string) =>
  sql<{ uid: string; fire_at: number }>(
    `SELECT r.uid, r.fire_at FROM reminders r JOIN users u ON u.id = r.target_user_id
      WHERE u.email = '${email}' AND r.kind = 'reminder' AND r.list = 'shared' AND r.done_at IS NULL
      ORDER BY r.fire_at`,
  );

async function add(page: Page, text: string) {
  await page.goto('/#plan');
  await page.keyboard.press('n');
  await page.getByRole('textbox', { name: 'What’s the plan?' }).fill(text);
  await page.getByRole('dialog').getByRole('button', { name: 'Ours' }).click();
  await page.getByRole('button', { name: /^(Send to|Add plan)/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

test('reminders follow the plan, arrive, and survive a lost subscription', async ({ browser }) => {
  test.setTimeout(180_000);
  const sam = await newPage(browser);
  const alex = await newPage(browser);
  await fakePushManager(alex);
  // Slow enough to see that "Synced" waits for the reminders as well.
  for (const page of [sam, alex])
    await page.route('**/push/reminders', async (route) => {
      if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
  const { alex: alexEmail } = await pairUp(sam, alex);

  // Alex turns on notifications, and gets a reminder at the start of plans.
  await alex.goto('/#settings/reminders');
  await alex.getByRole('switch', { name: 'Notifications on this device' }).click();
  await expect(alex.locator('.toast-host')).toContainText('Notifications on.');
  const timed = alex.getByRole('group', { name: 'Plans with a time' });
  await timed.getByRole('button', { name: 'Add a reminder' }).click();
  await timed.getByRole('button', { name: 'At the start' }).click();
  await synced(alex);

  // A plan of Alex's, and the app is closed the moment it says it's synced.
  await add(alex, 'Dinner in 40 days 7pm');
  await expect(alex.locator('.rail .demo')).not.toHaveText('Synced');
  await synced(alex);
  await alex.goto('about:blank');
  const [first, ...more] = waiting(alexEmail);
  expect(more).toEqual([]);
  expect(first?.fire_at).toBeGreaterThan(Date.now() + 38 * 86_400_000);

  // Sam, who has no notifications on, moves it: Alex's reminder moves too.
  await sam.goto('/#search');
  await sam.reload();
  await sam.getByRole('searchbox').fill('Dinner');
  await sam
    .getByRole('button', { name: /Dinner/ })
    .first()
    .click();
  const sheet = sam.getByRole('dialog', { name: 'Dinner' });
  await sheet.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = sam.getByRole('dialog', { name: 'Edit plan' });
  await form.locator('#pf-st').fill('20:30');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(sam.locator('.rail .demo')).not.toHaveText('Synced');
  await synced(sam);
  const moved = waiting(alexEmail);
  expect(moved.map((r) => r.fire_at)).toEqual([(first?.fire_at ?? 0) + 90 * 60_000]);

  // And deletes it: Alex isn't reminded of a plan that's gone.
  await sheet.getByRole('button', { name: 'Delete plan' }).click();
  await sheet.getByRole('button', { name: 'Tap again to confirm' }).click();
  await expect(sam.locator('.rail .demo')).not.toHaveText('Synced');
  await synced(sam);
  expect(waiting(alexEmail)).toEqual([]);

  // Back on Alex's phone, its subscription is gone (as iPhones do): it makes
  // a new one by itself.
  const endpoint = () =>
    alex.evaluate(
      () =>
        (JSON.parse(localStorage.getItem('e2e-push') ?? 'null') as { endpoint: string } | null)
          ?.endpoint,
    );
  await alex.goto('/#settings/reminders');
  const before = await endpoint();
  await alex.evaluate(() => localStorage.removeItem('e2e-push'));
  await alex.reload();
  await expect.poll(endpoint, { timeout: 15_000 }).toMatch(/^https:/);
  expect(await endpoint()).not.toBe(before);
  const toggle = alex.getByRole('switch', { name: 'Notifications on this device' });
  await expect(toggle).toBeChecked();
  const banner = alex.locator('.keybanner', { hasText: 'Notifications stopped on this device' });
  await expect(banner).toHaveCount(0);

  // When it can't, it says so, on every screen, and a tap brings them back.
  await alex.evaluate(() => {
    localStorage.removeItem('e2e-push');
    localStorage.setItem('e2e-push-refuse', '1');
  });
  await alex.goto('/#plan');
  await alex.reload();
  await expect(banner).toBeVisible({ timeout: 15_000 });
  await alex.evaluate(() => localStorage.removeItem('e2e-push-refuse'));
  await banner.getByRole('button', { name: 'Turn back on' }).click();
  await expect(banner).toHaveCount(0);
  await synced(alex);

  // A reminder that's due arrives and opens on Alex's phone. (The plan starts
  // in a few minutes; its reminder is brought forward, within the few minutes
  // that clocks may differ.)
  const soon = new Date(Date.now() + 3 * 60_000);
  const hhmm = `${String(soon.getHours()).padStart(2, '0')}:${String(soon.getMinutes()).padStart(2, '0')}`;
  await add(alex, `Tea ${soon.getHours() < new Date().getHours() ? 'tomorrow' : 'today'} ${hhmm}`);
  await expect(alex.locator('.rail .demo')).not.toHaveText('Synced');
  await synced(alex);
  expect(waiting(alexEmail)).toHaveLength(1);
  const sub = JSON.parse(
    (await alex.evaluate(() => localStorage.getItem('e2e-push'))) ?? 'null',
  ) as { endpoint: string; p256dh: string; auth: string; jwk: JsonWebKey };
  sql(
    `UPDATE reminders SET fire_at = ${Date.now() - 1000} WHERE kind = 'reminder' AND list = 'shared'`,
  );
  const ran = await sam.request.get(`${API}/cdn-cgi/handler/scheduled?cron=*+*+*+*+*`);
  expect(ran.ok()).toBe(true);
  type Push = { endpoint: string; body: string; ttl: string; urgency: string };
  let push: Push | undefined;
  await expect
    .poll(
      async () => {
        const all = (await (await sam.request.get(`${API}/dev/pushes`)).json()) as Push[];
        push = all.find((p) => p.endpoint === sub.endpoint);
        return !!push;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  // Good until an hour or so after the start, for a phone that's off.
  expect(Number(push?.ttl)).toBeGreaterThan(3600);
  expect(push?.urgency).toBe('high');
  const cdp = await alex.context().newCDPSession(alex);
  const registrationId = new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => {
      const r = e.registrations.find((x) => x.scopeURL.startsWith('http://localhost:4174'));
      if (r) resolve(r.registrationId);
    });
  });
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin: 'http://localhost:4174',
    registrationId: await registrationId,
    data: await openWebPush(unb64(push?.body ?? ''), sub),
  });
  await expect
    .poll(
      () =>
        alex.evaluate(async () =>
          (await (await navigator.serviceWorker.ready).getNotifications()).map(
            (n) => `${n.title}|${n.body}`,
          ),
        ),
      { timeout: 10_000 },
    )
    .toEqual([expect.stringMatching(/^Tea\|Starting now · /)]);
  // Sent once.
  expect(waiting(alexEmail)).toEqual([]);
});
