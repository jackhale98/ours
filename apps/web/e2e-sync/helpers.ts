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

/** Runs SQL on the local API's database, for what no screen shows. */
export function sql<T = Record<string, unknown>>(command: string): T[] {
  const out = execFileSync(
    'npx',
    [
      ...['wrangler', 'd1', 'execute', 'ours', '--local', '--persist-to', '.wrangler/state/e2e'],
      ...['--json', '--command', command],
    ],
    { cwd: new URL('../../api', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return (JSON.parse(out.toString()) as { results: T[] }[])[0]?.results ?? [];
}

/** Two people in one space, both past the setup, on their Plan tab. */
export async function pairUp(sam: Page, alex: Page, stamp = Date.now()) {
  const emails = { sam: `sam-${stamp}@example.com`, alex: `alex-${stamp}@example.com` };
  await sam.goto('/#start');
  await signUp(sam, emails.sam);
  await sam.getByRole('textbox', { name: 'Your first name' }).fill('Sam');
  await sam.getByRole('button', { name: 'Create our space' }).click();
  await recoveryPhrase(sam);
  await expect(sam.getByRole('heading', { name: 'Invite your partner' })).toBeVisible();
  await alex.goto((await sam.locator('.url code').textContent()) ?? '');
  await signUp(alex, emails.alex, 'paste');
  await alex.getByRole('textbox', { name: 'Your first name' }).fill('Alex');
  await alex.getByRole('button', { name: 'Join' }).click();
  await recoveryPhrase(alex);
  for (const page of [sam, alex]) {
    await expect(page.getByRole('heading', { name: 'Compare your safety code' })).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Not now' }).click();
    await expect(page.getByRole('heading', { name: 'This week', exact: true })).toBeVisible();
  }
  return emails;
}

/**
 * Headless browsers can't reach a real push service, so this stands in for
 * the browser's PushManager: a subscription with real P-256 keys on an
 * allowed push-service address. The private key stays in the test, which
 * plays the push service and the browser's decryption step.
 */
export async function fakePushManager(page: Page) {
  await page.context().grantPermissions(['notifications'], { origin: 'http://localhost:4174' });
  await page.addInitScript(() => {
    const b64 = (b: ArrayBuffer | Uint8Array) =>
      btoa(String.fromCharCode(...new Uint8Array(b)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    const load = () => {
      const raw = localStorage.getItem('e2e-push');
      return raw ? (JSON.parse(raw) as { endpoint: string; p256dh: string; auth: string }) : null;
    };
    const asSub = (s: { endpoint: string; p256dh: string; auth: string }) => ({
      endpoint: s.endpoint,
      options: { applicationServerKey: null },
      toJSON: () => ({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }),
      unsubscribe: async () => {
        localStorage.removeItem('e2e-push');
        return true;
      },
    });
    PushManager.prototype.getSubscription = async () => {
      const s = load();
      return (s ? asSub(s) : null) as unknown as PushSubscription;
    };
    PushManager.prototype.subscribe = async () => {
      if (localStorage.getItem('e2e-push-refuse')) throw new DOMException('no', 'NotAllowedError');
      const keys = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
        'deriveBits',
      ])) as CryptoKeyPair;
      const s = {
        endpoint: `https://fcm.googleapis.com/fcm/send/e2e-${Date.now()}`,
        p256dh: b64(await crypto.subtle.exportKey('raw', keys.publicKey)),
        auth: b64(crypto.getRandomValues(new Uint8Array(16))),
        jwk: await crypto.subtle.exportKey('jwk', keys.privateKey),
      };
      localStorage.setItem('e2e-push', JSON.stringify(s));
      return asSub(s) as unknown as PushSubscription;
    };
  });
}

export const unb64 = (t: string) => Buffer.from(t, 'base64url');

/** RFC 8291 decryption, as the receiving browser does it. */
export async function openWebPush(
  pushBody: Buffer,
  sub: { p256dh: string; auth: string; jwk: JsonWebKey },
): Promise<string> {
  const subtle = globalThis.crypto.subtle;
  const u8 = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);
  const body = u8(pushBody);
  const salt = body.slice(0, 16);
  const idlen = body[20] ?? 0;
  const asPublic = body.slice(21, 21 + idlen);
  const ecdhAlg = { name: 'ECDH', namedCurve: 'P-256' };
  const priv = await subtle.importKey('jwk', sub.jwk, ecdhAlg, false, ['deriveBits']);
  const sender = await subtle.importKey('raw', asPublic, ecdhAlg, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: sender }, priv, 256));
  const hkdf = async (
    s: Uint8Array<ArrayBuffer>,
    ikm: Uint8Array<ArrayBuffer>,
    info: Uint8Array<ArrayBuffer>,
    bits: number,
  ) =>
    new Uint8Array(
      await subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: s, info },
        await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']),
        bits,
      ),
    );
  const text = (t: string) => u8(Buffer.from(t));
  const ua = u8(unb64(sub.p256dh));
  const info = u8(Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPublic]));
  const ikm = await hkdf(u8(unb64(sub.auth)), ecdh, info, 256);
  const cek = await hkdf(salt, ikm, text('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await hkdf(salt, ikm, text('Content-Encoding: nonce\0'), 96);
  const key = await subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = Buffer.from(
    await subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, body.slice(21 + idlen)),
  );
  return plain.subarray(0, -1).toString('utf8');
}
