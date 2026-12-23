// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * On-device storage (IndexedDB). Everything that holds user content is
 * ciphertext: envelopes and outbox entries are the same encrypted envelopes
 * the server stores, and the key ring is wrapped with a non-extractable
 * WebCrypto key that never leaves this browser.
 */
import type { Envelope, EnvelopeInput } from '@ours/core/schema';
import { type DBSchema, deleteDB, type IDBPDatabase, openDB } from 'idb';

/** Why a change isn't in the space, though it's safe on this device. */
export type HeldReason = 'quota' | 'too_large' | 'refused';

export interface OutboxEntry {
  envelope: EnvelopeInput;
  base_rev: number;
  /** The server won't take it as it is: kept here, out of the way of the rest. */
  held?: { reason: HeldReason; at: number };
}

export interface OursDB extends DBSchema {
  kv: { key: string; value: unknown };
  envelopes: { key: string; value: Envelope };
  outbox: { key: string; value: OutboxEntry };
}
export type Db = IDBPDatabase<OursDB>;

const NAME = 'ours';
let dbp: Promise<Db> | null = null;
/** Set once this page has erased the device: nothing more is written until it reloads. */
let erased = false;

export function db(): Promise<Db> {
  if (erased) return Promise.reject(new Error('Signed out'));
  if (dbp) return dbp;
  const opening: Promise<Db> = openDB<OursDB>(NAME, 1, {
    upgrade(d) {
      d.createObjectStore('kv');
      d.createObjectStore('envelopes');
      d.createObjectStore('outbox');
    },
    // Another tab or the service worker needs this connection out of the way.
    blocking(_from, _to, event) {
      (event.target as IDBDatabase | null)?.close();
      if (dbp === opening) dbp = null;
    },
    // The browser closed it (iPhones do, for an app in the background).
    terminated() {
      if (dbp === opening) dbp = null;
    },
  });
  opening.catch(() => {
    if (dbp === opening) dbp = null;
  });
  dbp = opening;
  return opening;
}

/** Whether an error means the connection is gone, rather than the storage. */
function connectionLost(err: unknown): boolean {
  if (!(err instanceof DOMException)) return false;
  return (
    err.name === 'InvalidStateError' ||
    (err.name === 'UnknownError' && /connection|server lost/i.test(err.message))
  );
}

/** Runs storage work, once more on a new connection if the browser had closed this one. */
export async function withDb<T>(fn: (d: Db) => Promise<T>): Promise<T> {
  try {
    return await fn(await db());
  } catch (err) {
    if (!connectionLost(err)) throw err;
    dbp = null;
    return fn(await db());
  }
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return (await withDb((d) => d.get('kv', key))) as T | undefined;
}
export async function kvSet(key: string, value: unknown): Promise<void> {
  await withDb((d) => d.put('kv', value, key));
}

export async function kvDelete(key: string): Promise<void> {
  await withDb((d) => d.delete('kv', key));
}

/** What a device whose session ended keeps: changes it never sent, sealed. */
export interface Kept {
  userId: string;
  unsent: number;
  at: number;
}

/**
 * Empties the database in one step. `keepUnsentFor`: the session ended
 * without the person asking (`endSession` in session.ts): the keys and
 * everything synced go, and the sealed changes that never reached the server
 * stay for that person, with the copies they were based on. `ifSignedOut`:
 * only if no window has signed in meanwhile.
 */
export async function empty(
  opts: { keepUnsentFor?: string | undefined; ifSignedOut?: boolean } = {},
): Promise<void> {
  await withDb(async (d) => {
    const tx = d.transaction(['kv', 'envelopes', 'outbox'], 'readwrite');
    const kv = tx.objectStore('kv');
    const envelopes = tx.objectStore('envelopes');
    const outbox = tx.objectStore('outbox');
    if (!(opts.ifSignedOut && (await kv.get('session')))) {
      await kv.clear();
      if (opts.keepUnsentFor) {
        const unsent = new Set((await outbox.getAllKeys()).map(String));
        for (const id of await envelopes.getAllKeys())
          if (!unsent.has(String(id))) await envelopes.delete(id);
        const kept: Kept = { userId: opts.keepUnsentFor, unsent: unsent.size, at: Date.now() };
        await kv.put(kept, 'kept');
      } else {
        await envelopes.clear();
        await outbox.clear();
      }
    }
    await tx.done;
  });
}

/**
 * Removes what this app stored on the device, and writes nothing more until
 * the page reloads. The stores are emptied rather than the database deleted:
 * a delete waits for every other tab and the service worker to let go of it,
 * and until then nothing is removed.
 */
export async function erase(keepUnsentFor?: string): Promise<void> {
  try {
    await empty({ keepUnsentFor });
  } catch {
    // Storage that won't even open: the last resort, without waiting for
    // other tabs (they let go of it when asked).
    const d = await dbp?.catch(() => null);
    d?.close();
    dbp = null;
    await Promise.race([
      deleteDB(NAME).catch(() => {}),
      new Promise<void>((done) => setTimeout(done, 3000)),
    ]);
  }
  erased = true;
}

/** Forgets changes kept from an ended session (someone else signed in, or the person said so). */
export async function dropKept(): Promise<void> {
  await withDb(async (d) => {
    const tx = d.transaction(['kv', 'envelopes', 'outbox'], 'readwrite');
    await tx.objectStore('kv').delete('kept');
    await tx.objectStore('envelopes').clear();
    await tx.objectStore('outbox').clear();
    await tx.done;
  });
}

/** This page is about to reload because another tab signed out: write nothing more. */
export function stopStorage(): void {
  erased = true;
}
