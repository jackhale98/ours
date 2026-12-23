// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What windows of the app on one device tell each other (the installed app
 * and a browser tab, say). They share one database, so when one of them
 * syncs, saves or signs out, the others have to know. Only ids travel here,
 * never content, and nothing leaves the browser.
 */
export type TabMessage =
  /** These records changed on the device. */
  | { type: 'records'; spaceId: string; ids: string[] }
  /** Signed in, joined, or got new keys: read the account again. */
  | { type: 'account' }
  /** Signed out: the device is empty. */
  | { type: 'signed-out'; hash: string };

let channel: BroadcastChannel | null = null;
function open(): BroadcastChannel | null {
  if (!channel && typeof BroadcastChannel !== 'undefined')
    channel = new BroadcastChannel('ours-tabs');
  return channel;
}

export function tellTabs(message: TabMessage): void {
  try {
    open()?.postMessage(message);
  } catch {
    // Closed or not supported: other windows catch up when they come to the front.
  }
}

export function onTabMessage(fn: (message: TabMessage) => void): () => void {
  const c = open();
  const listen = (e: MessageEvent) => fn(e.data as TabMessage);
  c?.addEventListener('message', listen);
  return () => c?.removeEventListener('message', listen);
}
