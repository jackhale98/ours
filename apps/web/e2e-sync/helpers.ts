// SPDX-License-Identifier: AGPL-3.0-or-later
/** Signing up and setting up, as a person does it, against the local API. */
import { execFileSync } from 'node:child_process';
import { type Browser, expect, type Page } from '@playwright/test';

export const API = 'http://localhost:8788';

export async function magicLink(page: Page, email: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const res = await page.request.get(`${API}/dev/outbox?to=${encodeURIComponent(email)}`);
    const mails = (await res.json()) as { text: string }[];
    const link = mails.at(-1)?.text.match(/(http\S+#signin=[A-Za-z0-9_-]{43})/)?.[1];
    if (link) return link;
    await page.waitForTimeout(100);
  }
  throw new Error(`no magic link for ${email}`);
}

export async function signInCode(page: Page, email: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const res = await page.request.get(`${API}/dev/outbox?to=${encodeURIComponent(email)}`);
    const mails = (await res.json()) as { text: string }[];
    const code = mails.at(-1)?.text.match(/^\s+(\d{6})$/m)?.[1];
    if (code) return code;
    await page.waitForTimeout(100);
  }
  throw new Error(`no sign-in code for ${email}`);
}

export async function signUp(page: Page, email: string, how: 'open' | 'paste' | 'code' = 'open') {
  await expect(
    page.getByRole('heading', { name: /Sign in or create an account|Join your partner/ }),
  ).toBeVisible();
  await page.getByRole('textbox', { name: 'Email' }).fill(email);
  await page.getByRole('checkbox', { name: /16 or older/ }).check();
  await page.getByRole('button', { name: 'Email me a link' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  if (how === 'code') {
    // Typed where it was asked for: works whichever browser opened the email.
    await page
      .getByRole('textbox', { name: 'Code from the email' })
      .fill(await signInCode(page, email));
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    return;
  }
  const link = await magicLink(page, email);
  if (how === 'open') {
    // A link preview (press and hold on an iPhone) loads the page too: that
    // alone mustn't use up the link.
    const preview = await page.context().browser()?.newPage();
    if (preview) {
      await preview.goto(link);
      await expect(preview.getByRole('heading', { name: 'Sign in on this device' })).toBeVisible();
      await preview.close();
    }
    await page.goto(link);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    return;
  }
  // An iPhone Home Screen app can't open the link: it's copied and pasted instead.
  await page.getByRole('button', { name: 'Paste the sign-in link' }).click();
  await page.getByRole('textbox', { name: 'Paste the sign-in link' }).fill(link);
  await page.getByRole('button', { name: 'Use this link' }).click();
}

export async function recoveryPhrase(page: Page) {
  await expect(page.getByRole('heading', { name: 'Save your recovery phrase' })).toBeVisible();
  const words = await page
    .getByRole('list', { name: 'Recovery phrase' })
    .getByRole('listitem')
    .allTextContents();
  expect(words).toHaveLength(12);
  // One click copies all 12 words, in order, ready to paste back in.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: new URL(page.url()).origin,
  });
  await page.getByRole('button', { name: 'Copy all 12 words' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(words.join(' '));
  await page.getByRole('button', { name: 'I’ve saved them' }).click();
  for (const label of await page.locator('label[for^="rc-"]').allTextContents()) {
    const n = Number(label.replace(/\D/g, ''));
    await page.getByRole('textbox', { name: label, exact: true }).fill(words[n - 1] ?? '');
  }
  await page.getByRole('button', { name: 'Confirm' }).click();
  return words;
}

export async function newPage(browser: Browser) {
  const context = await browser.newContext();
  return context.newPage();
}

/** The API allows one address 20 sign-ins an hour; the specs together need more. */
export function allowSignIns() {
  execFileSync(
    'npx',
    [
      ...['wrangler', 'd1', 'execute', 'ours', '--local', '--persist-to', '.wrangler/state/e2e'],
      ...['--command', 'DELETE FROM rate_limits'],
    ],
    { cwd: new URL('../../api', import.meta.url).pathname, stdio: 'ignore' },
  );
}
