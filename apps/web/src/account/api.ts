// SPDX-License-Identifier: AGPL-3.0-or-later
/** Minimal JSON client for the Ours API. Bearer token auth; no cookies. */
import { API_URL } from '../config';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: unknown = null,
  ) {
    super(message);
  }
}

let token: string | null = null;
export const setToken = (t: string | null) => {
  token = t;
};

/** Called when the server no longer knows this device's session (session.ts). */
let onSignedOut: () => void = () => {};
export const whenSignedOut = (fn: () => void) => {
  onSignedOut = fn;
};

/** How long to wait for an answer: a network that never replies counts as offline. */
const TIMEOUT_MS = 20_000;

export async function api<T = unknown>(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    auth?: boolean;
    raw?: boolean;
    timeout?: number;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  const sent = init.auth !== false ? token : null;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (sent) headers.Authorization = `Bearer ${sent}`;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), init.timeout ?? TIMEOUT_MS);
  const unreachable = () =>
    stop.signal.aborted
      ? new ApiError(0, 'timeout', 'Ours didn’t answer. Check your connection and try again.')
      : new ApiError(0, 'offline', 'You seem to be offline.');
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${API_URL.replace(/\/$/, '')}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: stop.signal,
    });
    text = await res.text();
  } catch {
    throw unreachable();
  } finally {
    clearTimeout(timer);
  }
  // `raw`: the caller wants the body as text (e.g. a relayed calendar).
  if (init.raw && res.ok) return text as T;
  let json: { error?: string; message?: string } | null = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Not from Ours: a hotel's sign-in page, or a proxy's error page.
    if (res.ok) throw new ApiError(0, 'offline', 'You seem to be offline.');
  }
  if (!res.ok) {
    if (res.status === 401 && json?.error === 'unauthenticated' && sent && sent === token)
      onSignedOut();
    throw new ApiError(
      res.status,
      json?.error ?? 'error',
      json?.message ?? 'Something went wrong.',
      json,
    );
  }
  return json as T;
}
