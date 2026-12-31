// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The sync engine for a signed-in account (ADR 0004).
 *
 * - Local writes are sealed (encrypted, scope-checked) and put in an
 *   IndexedDB outbox with the rev they were based on, then pushed in batches.
 * - Pulls fetch envelopes after a stored cursor, decrypt them on device and
 *   merge with any pending local change (core/sync mergeRecord).
 * - The server's copy of each record is kept (as ciphertext) as the merge base.
 * - Several windows of the app share one database. Each remembers which
 *   version of a record it's showing, so one that's behind merges with what
 *   the others stored instead of overwriting it, and they tell each other
 *   what changed (tabs.ts).
 * - A change the server refuses (too large, the space is full) stays on this
 *   device, set aside so the rest still syncs, and the person is told.
 * - Triggers: start, visibility regained, every 30 s while visible, 500 ms
 *   after local writes, and on demand (e.g. a push notification).
 */

import {
  CryptoError,
  fromBase64Url,
  type KeyRing,
  openDecodedRecord,
  type RecordHeader,
  sealDecodedRecord,
  toBase64Url,
} from '@ours/core/crypto';
import type { DecodedRecord, Envelope, EnvelopeInput } from '@ours/core/schema';
import { MAX_PUSH, mergeRecord, type PullResponse, type PushResponse } from '@ours/core/sync';
import { signal } from '@preact/signals';
import type { IDBPTransaction } from 'idb';
import {
  applyRemote,
  type Backend,
  clearStore,
  type Entry,
  findEntry,
  loadEntries,
  type Slot,
  setBackend,
} from '../app/model';
import { BUILD } from '../config';
import { ApiError, api } from './api';
import { loadArrivals, noteArrivals, startArrivals } from './arrivals';
import {
  type Db,
  db,
  type HeldReason,
  kvGet,
  kvSet,
  type OursDB,
  type OutboxEntry,
  withDb,
} from './db';
import { combine, nameRecord, nextBatch, type Refused, tooLarge } from './outbox';
import { onTabMessage, tellTabs } from './tabs';

export type SyncStatus = 'synced' | 'syncing' | 'offline' | 'error';
export const syncStatus = signal<SyncStatus>('syncing');

export interface SyncContext {
  ring: KeyRing;
  userId: string;
  deviceId: string;
  spaceId: string;
  slot: Slot;
  /** Minimum key versions after a rotation, and the revision it happened at (ADR 0013). */
  floor?: { space: number; personal: number; rotatedRev: number };
  /** The server refused this device's keys as out of date. */
  onStaleKeys?: () => void;
  /** A sync reached the end, both ways. */
  onSynced?: () => void;
}

/** True when this device lacks the keys the server now requires (ADR 0013). */
export const needsNewKeys = signal(false);
/**
 * Some synced records wouldn't open in this version of the app (usually
 * written by a newer one). They're kept and read again once it updates;
 * meanwhile edits to them wait, so the app asks to be updated.
 */
export const heldForUpdate = signal(false);

/** Changes on this device that haven't reached the server. */
export const unsent = signal(0);
/** Of those, the ones the server refused: kept here, and the person is told. */
export const refused = signal<readonly Refused[]>([]);
/** The last change couldn't be stored on this device: it's only in this window. */
export const saveFailed = signal(false);

type Live = Extract<DecodedRecord, { deleted: false }>;

/** A version of a record, as this window shows it. The nonce says which. */
interface Shown {
  nonce: string;
  rec: DecodedRecord;
}
/** A change made in this window, on its way to storage. */
interface Write {
  id: string;
  envelope: EnvelopeInput;
  rec: DecodedRecord;
  /** What the person was looking at when they made it. */
  loaded: Shown | undefined;
}
/** A version of a record to show. */
interface Incoming {
  id: string;
  envelope: Envelope | EnvelopeInput;
  rec: DecodedRecord;
}

const headerOf = (e: Envelope | EnvelopeInput): RecordHeader => ({
  id: e.id,
  space_id: e.space_id,
  scope: e.scope,
  owner_user_id: e.owner_user_id,
  key_version: e.key_version,
  deleted: e.deleted,
});

export class SyncEngine implements Backend {
  readonly mode = 'account' as const;
  private pushTimer: ReturnType<typeof setTimeout> | undefined;
  private interval: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  /** Stopped with no other engine taking over: signing out, or another space. */
  private gone = false;
  private caught = false;
  /** Which version of each record this window shows. */
  private readonly shown = new Map<string, Shown>();
  /** Changes made here and not stored yet, in order. */
  private readonly queue: Write[] = [];
  private saving: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** How far this window has taken in the server's changes (other windows move the stored cursor too). */
  private seen = -1;
  /** Set to send what the server refused for want of space once more. */
  private freed = false;
  private readonly cleanup: (() => void)[] = [];

  constructor(private readonly ctx: SyncContext) {}

  /**
   * True once a pull has reached the end of the server's changes in this
   * session, and no sync has failed since. Until then this device may not
   * know every deletion, so import waits (security review 0004, condition A).
   */
  caughtUp(): boolean {
    // Records held back for want of keys aren't stored yet, so this device
    // doesn't know all its ids until they arrive (review 0004 re-check, N6).
    return this.caught && !needsNewKeys.value;
  }

  deviceId(): string {
    return this.ctx.deviceId;
  }

  spaceId(): string {
    return this.ctx.spaceId;
  }

  /** Every id stored on this device for the space: synced (incl. deleted) and pending. */
  async knownIds(): Promise<Set<string>> {
    const d = await db();
    const ids = new Set<string>();
    for (const e of await d.getAll('envelopes')) if (e.space_id === this.ctx.spaceId) ids.add(e.id);
    for (const k of await d.getAllKeys('outbox')) ids.add(String(k));
    return ids;
  }

  /**
   * Ids of every record of this space that isn't deleted, as far as this
   * device knows: synced ones (readable or not) and unsent ones.
   */
  async liveIds(): Promise<string[]> {
    const d = await db();
    const ids = new Set<string>();
    for (const e of await d.getAll('envelopes'))
      if (e.space_id === this.ctx.spaceId && !e.deleted) ids.add(e.id);
    for (const o of await d.getAll('outbox'))
      if (o.envelope.space_id === this.ctx.spaceId && !o.envelope.deleted) ids.add(o.envelope.id);
    return [...ids];
  }

  private cursorKey() {
    return `cursor:${this.ctx.spaceId}`;
  }

  /** The last change from the server that this window shows. */
  async cursor(): Promise<number> {
    const stored = (await kvGet<number>(this.cursorKey())) ?? 0;
    if (stored > this.seen) {
      // Another window got more: take it in before saying so.
      await this.reload();
      this.seen = stored;
    }
    return stored;
  }

  private slotFor(ownerUserId: string | null): Slot | null {
    if (ownerUserId === null) return null;
    return ownerUserId === this.ctx.userId ? this.ctx.slot : this.ctx.slot === 'a' ? 'b' : 'a';
  }

  /** The newest key version this device holds for a record's scope. */
  private latestVersion(scope: 'space' | 'user'): number {
    const keys =
      scope === 'user' ? this.ctx.ring.personalKeys() : this.ctx.ring.spaceKeys(this.ctx.spaceId);
    return Math.max(0, ...keys.map((k) => k.version));
  }

  /**
   * A record under a key version this device doesn't hold (review 0005, L3):
   * a newer one, or a gap in the ring. Its data is kept until the key comes.
   */
  private unknownKey(e: Envelope | EnvelopeInput): boolean {
    const keys =
      e.scope === 'user' ? this.ctx.ring.personalKeys() : this.ctx.ring.spaceKeys(this.ctx.spaceId);
    if (e.scope === 'user' && e.owner_user_id !== this.ctx.userId) return false;
    return !keys.some((k) => k.version === e.key_version);
  }

  private repullKey() {
    return `repull:${this.ctx.spaceId}`;
  }

  private unreadableKey() {
    return `unreadable:${this.ctx.spaceId}`;
  }

  /** Decrypts and validates an envelope. Null if this device can't or shouldn't show it. */
  private open(e: Envelope | EnvelopeInput): DecodedRecord | null {
    // After a rotation, old keys are decrypt-only: a record under an old
    // version that the server says arrived after the rotation is refused
    // (crypto review 0001, M1).
    const floor = this.ctx.floor;
    if (floor && 'rev' in e) {
      const min = e.scope === 'user' ? floor.personal : floor.space;
      const own = e.scope === 'space' || e.owner_user_id === this.ctx.userId;
      if (own && e.key_version < min && e.rev > floor.rotatedRev) return null;
    }
    try {
      const r = openDecodedRecord(this.ctx.ring, headerOf(e), {
        nonce: fromBase64Url(e.nonce),
        ciphertext: fromBase64Url(e.ciphertext),
      });
      return r.ok ? r.record : null;
    } catch (err) {
      if (!(err instanceof CryptoError)) throw err;
      return null;
    }
  }

  private toEntry(e: Envelope | EnvelopeInput, rec: DecodedRecord): Entry | null {
    if (rec.deleted) return null;
    // Unsent changes are this person's; synced ones say who wrote them last.
    const by = 'updated_by' in e ? this.slotFor(e.updated_by) : this.ctx.slot;
    return {
      id: e.id,
      scope: e.scope,
      owner: this.slotFor(e.owner_user_id),
      rec: rec as Live,
      ...(by ? { by } : {}),
    };
  }

  private seal(entry: { id: string; scope: 'space' | 'user' }, rec: DecodedRecord): EnvelopeInput {
    const sealed = sealDecodedRecord(
      this.ctx.ring,
      { id: entry.id, space_id: this.ctx.spaceId, scope: entry.scope },
      rec,
    );
    return {
      ...sealed.header,
      nonce: toBase64Url(sealed.nonce),
      ciphertext: toBase64Url(sealed.ciphertext),
    } as EnvelopeInput;
  }

  /** Loads the local copy (server versions overlaid with pending writes) into the UI. */
  async start(): Promise<void> {
    // Records skipped for want of keys are pulled again from where they
    // began, so they merge against the true base now (review 0005, M5).
    // Records this app couldn't read are pulled again once it has updated
    // (review 0005 re-review 2, Info).
    const unreadable = await kvGet<{ since: number; build: string }>(this.unreadableKey());
    heldForUpdate.value = !!unreadable && unreadable.build === BUILD.commit;
    if (unreadable && unreadable.build !== BUILD.commit) {
      const cursor = (await kvGet<number>(this.cursorKey())) ?? 0;
      await kvSet(this.cursorKey(), Math.min(cursor, unreadable.since));
      await withDb((d) => d.delete('kv', this.unreadableKey()));
    }
    const repull = await kvGet<number>(this.repullKey());
    if (repull !== undefined) {
      const cursor = (await kvGet<number>(this.cursorKey())) ?? 0;
      await kvSet(this.cursorKey(), Math.min(cursor, repull));
      await withDb((d) => d.delete('kv', this.repullKey()));
    }
    const { envelopes, pending } = await withDb(async (d) => {
      const tx = d.transaction(['envelopes', 'outbox'], 'readwrite');
      const pending: OutboxEntry[] = [];
      for (const o of await tx.objectStore('outbox').getAll()) {
        let next = o;
        // Written before this device got the new keys: re-seal under them.
        if (o.envelope.key_version < this.latestVersion(o.envelope.scope)) {
          const rec = this.open(o.envelope);
          if (rec) next = { ...o, envelope: this.seal(o.envelope, rec) };
        }
        // What was refused before gets another go at each start.
        if (next.held && !tooLarge(next.envelope.ciphertext))
          next = { envelope: next.envelope, base_rev: next.base_rev };
        if (next !== o) await tx.objectStore('outbox').put(next, o.envelope.id);
        pending.push(next);
      }
      const envelopes = await tx.objectStore('envelopes').getAll();
      await tx.done;
      return { envelopes, pending };
    });
    const entries: Entry[] = [];
    const seen = new Set<string>();
    const load = (e: Envelope | EnvelopeInput) => {
      const rec = this.open(e);
      if (!rec) return;
      this.shown.set(e.id, { nonce: e.nonce, rec });
      const entry = this.toEntry(e, rec);
      if (entry) entries.push(entry);
    };
    for (const o of pending) {
      seen.add(o.envelope.id);
      load(o.envelope);
    }
    for (const e of envelopes) {
      if (e.space_id !== this.ctx.spaceId || seen.has(e.id)) continue;
      load(e);
    }
    await loadArrivals(this.ctx, () =>
      entries
        .filter((e) => e.by && e.by !== this.ctx.slot)
        .map((e) => ({ id: e.id, updated_at: e.rec.updated_at })),
    ).catch(() => {});
    loadEntries(this.ctx.slot, entries);
    setBackend(this);
    this.tally(pending);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') {
        // Put away right after a change: phones stop apps soon after.
        if (this.queue.length || unsent.value) void this.sync();
        return;
      }
      // Another window may have stored changes while this one was asleep.
      void this.reload().catch(() => {});
      void this.sync();
    };
    const onOnline = () => void this.sync();
    // Closing now would lose a change that isn't stored.
    const onLeave = (e: BeforeUnloadEvent) => {
      if (saveFailed.value) e.preventDefault();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    window.addEventListener('beforeunload', onLeave);
    this.cleanup.push(
      () => document.removeEventListener('visibilitychange', onVisible),
      () => window.removeEventListener('online', onOnline),
      () => window.removeEventListener('beforeunload', onLeave),
      onTabMessage((m) => {
        if (m.type === 'records' && m.spaceId === this.ctx.spaceId)
          void this.reload(m.ids).catch(() => {});
      }),
    );
    // Changes made while this was loading.
    void this.reload().catch(() => {});
    this.interval = setInterval(() => {
      if (document.visibilityState === 'visible') void this.sync();
    }, 30_000);
    void this.sync().then(() => this.sweep());
  }

  /**
   * Every device that holds the current keys re-seals what it has stored
   * under older ones, once it has caught up (review 0005, M2): records the
   * rotating device never had, or couldn't finish, still get done.
   */
  private async sweep(): Promise<void> {
    if (this.stopped || !this.caught || needsNewKeys.value) return;
    await this.reencryptAll();
  }

  /** Syncs until caught up with the server and nothing is left that it would take. */
  async settle(): Promise<boolean> {
    for (let i = 0; i < 5 && !this.stopped; i++) {
      await this.sync();
      const pending = (await (await db()).getAll('outbox')).filter((o) => !o.held).length;
      if (this.caught && pending === 0) return true;
      if (!this.caught) return false;
    }
    return false;
  }

  /** `restarting`: a new engine takes over at once, so the app stays in account mode. */
  stop(restarting = false): void {
    this.stopped = true;
    clearInterval(this.interval);
    clearTimeout(this.pushTimer);
    for (const fn of this.cleanup.splice(0)) fn();
    // Changes not stored yet still are, even while the next engine runs.
    if (restarting) return;
    this.gone = true;
    this.queue.length = 0;
    clearTimeout(this.saveTimer);
    // Nothing of the account's stays in memory: what's in the store next is
    // the demo's, which is kept as plain text.
    clearStore();
    setBackend(null);
    this.shown.clear();
    unsent.value = 0;
    refused.value = [];
    saveFailed.value = false;
  }

  /* ---------- this window's own changes ---------- */

  /** Backend: encrypt local changes into the outbox, then push soon. */
  write(upserts: Entry[], removed: Entry[]): void {
    // Honest status: a local change isn't synced until it has been pushed.
    syncStatus.value = 'syncing';
    const now = Date.now();
    const add = (e: Entry, rec: DecodedRecord) => {
      const envelope = this.seal(e, rec);
      this.queue.push({ id: e.id, envelope, rec, loaded: this.shown.get(e.id) });
      this.shown.set(e.id, { nonce: envelope.nonce, rec });
    };
    for (const e of upserts) add(e, e.rec);
    for (const e of removed)
      add(e, {
        kind: e.rec.kind,
        deleted: true,
        data: null,
        updated_at: Math.max(now, e.rec.updated_at + 1),
        device_id: this.ctx.deviceId,
      });
    void this.save();
  }

  /**
   * Stores what's queued. If the device won't take it (its storage was closed
   * or is full), the queue stays and is tried again, and the person is told:
   * until then the change is only in this window.
   */
  save(): Promise<void> {
    this.saving ??= this.saveQueued().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  private async saveQueued(): Promise<void> {
    clearTimeout(this.saveTimer);
    if (!this.queue.length) return;
    try {
      while (this.queue.length) {
        const batch = this.queue.slice();
        const merged = await withDb((d) => this.store(d, batch));
        this.queue.splice(0, batch.length);
        this.show(merged);
        tellTabs({
          type: 'records',
          spaceId: this.ctx.spaceId,
          ids: [...new Set(batch.map((w) => w.id))],
        });
      }
      saveFailed.value = false;
      void this.count();
      if (this.stopped) return;
      clearTimeout(this.pushTimer);
      this.pushTimer = setTimeout(() => void this.sync(), 500);
    } catch {
      if (!this.queue.length) return;
      saveFailed.value = true;
      this.saveTimer = setTimeout(() => void this.save(), 5_000);
    }
  }

  /** Puts changes in the outbox, merged with anything another window stored meanwhile. */
  private async store(d: Db, batch: readonly Write[]): Promise<Incoming[]> {
    const tx = d.transaction(['outbox', 'envelopes'], 'readwrite');
    const merged: Incoming[] = [];
    for (const w of batch) {
      const pending = await tx.objectStore('outbox').get(w.id);
      const base = await tx.objectStore('envelopes').get(w.id);
      const current = pending?.envelope ?? base;
      let envelope = w.envelope;
      if (current && current.nonce !== w.loaded?.nonce) {
        const stored = this.open(current);
        const result =
          stored &&
          combine(w.loaded?.rec, w.rec, stored, {
            now: Date.now(),
            device_id: this.ctx.deviceId,
          });
        if (stored && !result) {
          merged.push({ id: w.id, envelope: current, rec: stored });
          continue;
        }
        if (result && result !== w.rec) {
          envelope = this.seal(w.envelope, result);
          merged.push({ id: w.id, envelope, rec: result });
        }
      }
      await tx.objectStore('outbox').put(
        {
          envelope,
          base_rev: pending?.base_rev ?? base?.rev ?? 0,
          ...(tooLarge(envelope.ciphertext)
            ? { held: { reason: 'too_large' as const, at: Date.now() } }
            : {}),
        },
        w.id,
      );
    }
    await tx.done;
    return merged;
  }

  /**
   * Shows versions that came from the server or another window. A record with
   * a change still on its way to storage is left alone: storing it merges.
   */
  private show(incoming: readonly Incoming[]): void {
    if (this.stopped || !incoming.length) return;
    const waiting = new Set(this.queue.map((w) => w.id));
    const upserts: Entry[] = [];
    const removed: string[] = [];
    for (const { id, envelope, rec } of incoming) {
      if (waiting.has(id)) continue;
      this.shown.set(id, { nonce: envelope.nonce, rec });
      const entry = this.toEntry(envelope, rec);
      if (entry) upserts.push(entry);
      else removed.push(id);
    }
    applyRemote(upserts, removed);
  }

  /** Reads records another window changed (or all of them) into this one. */
  private async reload(ids?: readonly string[]): Promise<void> {
    const found = await withDb(async (d) => {
      const tx = d.transaction(['outbox', 'envelopes']);
      const latest = new Map<string, Envelope | EnvelopeInput>();
      if (ids) {
        for (const id of ids) {
          const e =
            (await tx.objectStore('outbox').get(id))?.envelope ??
            (await tx.objectStore('envelopes').get(id));
          if (e) latest.set(id, e);
        }
      } else {
        for (const e of await tx.objectStore('envelopes').getAll()) latest.set(e.id, e);
        for (const o of await tx.objectStore('outbox').getAll())
          latest.set(o.envelope.id, o.envelope);
      }
      return latest;
    });
    const incoming: Incoming[] = [];
    for (const [id, envelope] of found) {
      if (envelope.space_id !== this.ctx.spaceId) continue;
      if (envelope.nonce === this.shown.get(id)?.nonce) continue;
      const rec = this.open(envelope);
      if (rec) incoming.push({ id, envelope, rec });
    }
    this.show(incoming);
    await this.count();
  }

  /** How much is waiting here, and what the server refused. */
  private async count(): Promise<void> {
    const all = await withDb((d) => d.getAll('outbox')).catch(() => null);
    if (all && !this.stopped) this.tally(all);
  }

  private tally(outbox: readonly OutboxEntry[]): void {
    unsent.value = outbox.length;
    const next = outbox.flatMap((o): Refused[] => {
      if (!o.held) return [];
      const rec = this.open(o.envelope);
      // What the partner sees of a calendar has no name in it: use mine.
      const cal =
        rec?.kind === 'cal_snapshot' && !rec.deleted
          ? findEntry(rec.data.calendar_id)?.rec
          : undefined;
      return [{ id: o.envelope.id, reason: o.held.reason, what: nameRecord(cal ?? rec) }];
    });
    if (next.length || refused.value.length) refused.value = next;
  }

  /** "Try again": sends what the server refused once more. */
  async retryRefused(): Promise<void> {
    await this.release(() => true);
    await this.sync();
  }

  /** Puts set-aside changes back in line. True if there were any. */
  private async release(which: (reason: HeldReason) => boolean): Promise<boolean> {
    return withDb(async (d) => {
      const tx = d.transaction('outbox', 'readwrite');
      let any = false;
      for (const o of await tx.store.getAll()) {
        if (!o.held || !which(o.held.reason) || tooLarge(o.envelope.ciphertext)) continue;
        await tx.store.put({ envelope: o.envelope, base_rev: o.base_rev }, o.envelope.id);
        any = true;
      }
      await tx.done;
      return any;
    });
  }

  /** Sets a refused change aside, unless it was changed again since it was sent. */
  private async hold(sent: OutboxEntry, reason: HeldReason): Promise<void> {
    await withDb(async (d) => {
      const tx = d.transaction('outbox', 'readwrite');
      const id = sent.envelope.id;
      const o = await tx.store.get(id);
      if (o?.envelope.nonce === sent.envelope.nonce)
        await tx.store.put({ ...o, held: { reason, at: Date.now() } }, id);
      await tx.done;
    });
  }

  /**
   * After a rotation: re-seal every record this device can read and write
   * under the newest keys and push them, so live data no longer depends on
   * keys a removed device holds (ADR 0013).
   */
  async reencryptAll(): Promise<number> {
    const n = await withDb(async (d) => {
      const tx = d.transaction(['outbox', 'envelopes'], 'readwrite');
      let n = 0;
      for (const e of await tx.objectStore('envelopes').getAll()) {
        if (
          e.space_id !== this.ctx.spaceId ||
          (e.scope === 'user' && e.owner_user_id !== this.ctx.userId) ||
          e.key_version >= this.latestVersion(e.scope)
        )
          continue;
        const pending = await tx.objectStore('outbox').get(e.id);
        const source = pending?.envelope ?? e;
        const rec = this.open(source);
        if (!rec) continue;
        const envelope = this.seal(source, rec);
        await tx
          .objectStore('outbox')
          .put({ envelope, base_rev: pending?.base_rev ?? e.rev }, e.id);
        // The same content, sealed again: this window still shows it.
        const shown = this.shown.get(e.id);
        if (shown?.nonce === source.nonce) shown.nonce = envelope.nonce;
        n++;
      }
      await tx.done;
      return n;
    });
    if (n) await this.sync();
    return n;
  }

  /* ---------- syncing ---------- */

  /** One sync pass (push, then pull). Concurrent calls coalesce. */
  sync(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      syncStatus.value = 'syncing';
      try {
        await this.save();
        do {
          this.again = false;
          // Trouble sending must not stop this device hearing from the other
          // (unless it's the connection, or the sign-in).
          let trouble: unknown;
          try {
            await this.push();
          } catch (err) {
            if (!(err instanceof ApiError) || err.status === 0 || err.status === 401) throw err;
            trouble = err;
          }
          await this.pull();
          if (trouble) throw trouble;
          // Something was deleted: there may be room for what was refused.
          if (this.freed) {
            this.freed = false;
            if (await this.release((r) => r === 'quota')) this.again = true;
          }
        } while (this.again && !this.stopped);
        if (this.stopped) return;
        syncStatus.value = this.queue.length ? 'syncing' : 'synced';
        this.ctx.onSynced?.();
      } catch (err) {
        this.caught = false;
        if (!this.stopped)
          syncStatus.value = err instanceof ApiError && err.status === 0 ? 'offline' : 'error';
      } finally {
        this.running = null;
        void this.count();
      }
    })();
    return this.running;
  }

  /** Tells other windows, and shows here, what a sync changed. */
  private changed(ids: string[], incoming: readonly Incoming[]): void {
    void noteArrivals(this.ctx, incoming, (id) => this.shown.get(id)?.rec).catch(() => {});
    this.show(incoming);
    if (ids.length) tellTabs({ type: 'records', spaceId: this.ctx.spaceId, ids });
  }

  private staleKeys(): void {
    const known = needsNewKeys.value;
    needsNewKeys.value = true;
    if (!known) this.ctx.onStaleKeys?.();
  }

  private async push(): Promise<void> {
    /** Can't be sent in this pass: they wait for an update of the app. */
    const skip = new Set<string>();
    let limit = MAX_PUSH;
    while (!this.stopped) {
      const items = nextBatch(await withDb((d) => d.getAll('outbox')), skip, limit);
      if (!items.length) return;
      let res: PushResponse;
      try {
        res = await api<PushResponse>('/sync/push', {
          timeout: 60_000,
          body: {
            space_id: this.ctx.spaceId,
            items: items.map((o) => ({ envelope: o.envelope, base_rev: o.base_rev })),
          },
        });
      } catch (err) {
        // The whole request was refused: find the one that's to blame, so it
        // never holds up the others.
        const blame = err instanceof ApiError && [400, 413, 422].includes(err.status);
        if (!blame || !items[0]) throw err;
        if (items.length > 1) limit = Math.floor(items.length / 2);
        else {
          await this.hold(items[0], err.status === 413 ? 'too_large' : 'refused');
          limit = MAX_PUSH;
        }
        continue;
      }
      if (this.gone) return;
      const incoming: Incoming[] = [];
      const ids: string[] = [];
      let stale = false;
      for (const [i, result] of res.results.entries()) {
        const sent = items[i];
        if (!result || !sent) continue;
        // Another engine took over: note what arrived, and leave it the rest.
        if (this.stopped && result.status !== 'ok') continue;
        const id = sent.envelope.id;
        ids.push(id);
        if (result.status === 'ok') {
          if (await this.accepted(sent, result.rev)) this.freed = true;
        } else if (result.status === 'conflict') {
          const held = await withDb(async (d) => {
            const tx = d.transaction(['envelopes', 'outbox'], 'readwrite');
            const found: Incoming[] = [];
            const r = await this.resolve(tx, result.current, found);
            await tx.done;
            incoming.push(...found);
            return r;
          });
          // Can't merge without the key: hold it, don't resend in a loop (L5).
          if (held === 'key') stale = true;
          // Can't merge with a copy that won't open: keep the change, and
          // leave it out of this pass instead of resending it (re-review N6).
          if (held === 'unreadable') skip.add(id);
        } else if (result.reason === 'stale_key' || result.reason === 'unknown_key') {
          // Keys were rotated elsewhere. Keep the change: it is re-sealed
          // once this device has the new keys.
          stale = true;
        } else {
          // The rest still syncs; this one stays here and the person is told.
          await this.hold(
            sent,
            result.reason === 'quota' || result.reason === 'too_large' ? result.reason : 'refused',
          );
        }
      }
      this.changed(ids, incoming);
      if (stale) {
        this.staleKeys();
        return;
      }
    }
  }

  /** The server took a change. True if the space has more room for it. */
  private async accepted(sent: OutboxEntry, rev: number): Promise<boolean> {
    return withDb(async (d) => {
      const id = sent.envelope.id;
      // One transaction, so a change made meanwhile is never deleted unsent.
      const tx = d.transaction(['envelopes', 'outbox'], 'readwrite');
      const base = await tx.objectStore('envelopes').get(id);
      if (!base || base.rev < rev)
        await tx.objectStore('envelopes').put(
          {
            ...sent.envelope,
            rev,
            updated_at: Date.now(),
            updated_by: this.ctx.userId,
          } as Envelope,
          id,
        );
      const current = await tx.objectStore('outbox').get(id);
      if (current?.envelope.nonce === sent.envelope.nonce)
        await tx.objectStore('outbox').delete(id);
      else if (current) await tx.objectStore('outbox').put({ ...current, base_rev: rev }, id);
      await tx.done;
      return !!base && base.ciphertext.length > sent.envelope.ciphertext.length;
    });
  }

  /** Merges a server version with whatever this device has for the record. */
  private async resolve(
    tx: IDBPTransaction<OursDB, ('envelopes' | 'outbox')[], 'readwrite'>,
    remoteEnv: Envelope,
    incoming: Incoming[],
  ): Promise<'done' | 'key' | 'unreadable'> {
    const id = remoteEnv.id;
    const envelopes = tx.objectStore('envelopes');
    const outbox = tx.objectStore('outbox');
    const baseEnv = await envelopes.get(id);
    const pending = await outbox.get(id);
    // Another window already stored this version or a later one: show that.
    if (
      baseEnv &&
      (baseEnv.rev > remoteEnv.rev ||
        (baseEnv.rev === remoteEnv.rev && (!pending || pending.base_rev === remoteEnv.rev)))
    ) {
      const stored = pending?.envelope ?? baseEnv;
      const rec = stored.nonce === this.shown.get(id)?.nonce ? null : this.open(stored);
      if (rec) incoming.push({ id, envelope: stored, rec });
      return 'done';
    }
    // A copy under an older key than the one this device already has for
    // the record is a rollback, never a real change (review 0005, M6).
    if (baseEnv && baseEnv.scope === remoteEnv.scope && remoteEnv.key_version < baseEnv.key_version)
      return 'unreadable';
    const remote = this.open(remoteEnv);
    // Under keys this device doesn't have yet: keep showing what it has
    // (and any pending change) until the key update arrives. The stored
    // base stays as it was, so the later merge is three-way against the
    // true base (review 0005, M5).
    if (!remote && this.unknownKey(remoteEnv)) return 'key';
    // Won't open with keys this device holds: damaged, refused as written
    // under an old key after the rotation, or from a newer app. It is not
    // a deletion: what this device has, and any unsynced change, stay
    // (review 0005 re-review, N6). A real deletion opens as one.
    if (!remote) return 'unreadable';
    await envelopes.put(remoteEnv, id);
    const local = pending ? this.open(pending.envelope) : baseEnv ? this.open(baseEnv) : null;
    const base = baseEnv ? (this.open(baseEnv) ?? undefined) : undefined;
    const outcome = mergeRecord(base, local ?? undefined, remote, !!pending, {
      now: Date.now(),
      device_id: this.ctx.deviceId,
    });
    if (outcome.action === 'take-remote') {
      if (pending) await outbox.delete(id);
      incoming.push({ id, envelope: remoteEnv, rec: outcome.record });
      return 'done';
    }
    const envelope =
      outcome.action === 'merged'
        ? this.seal(remoteEnv, outcome.record)
        : (pending?.envelope ?? this.seal(remoteEnv, outcome.record));
    await outbox.put({ envelope, base_rev: remoteEnv.rev }, id);
    this.again = true;
    incoming.push({ id, envelope, rec: outcome.record });
    return 'done';
  }

  private async pull(): Promise<void> {
    let since = (await kvGet<number>(this.cursorKey())) ?? 0;
    while (!this.stopped) {
      const page = await api<PullResponse>(
        `/sync/pull?space_id=${encodeURIComponent(this.ctx.spaceId)}&since=${since}`,
        { timeout: 60_000 },
      );
      if (this.stopped) return;
      let held = false;
      let unreadable = false;
      const { incoming, deleted } = await withDb(async (d) => {
        const tx = d.transaction(['envelopes', 'outbox'], 'readwrite');
        const incoming: Incoming[] = [];
        let deleted = false;
        for (const env of page.envelopes) {
          const r = await this.resolve(tx, env, incoming);
          if (r === 'key') held = true;
          if (r === 'unreadable') unreadable = true;
          if (env.deleted) deleted = true;
        }
        await tx.done;
        return { incoming, deleted };
      });
      if (deleted && refused.value.length) this.freed = true;
      if (unreadable) {
        // Pulled again after the app updates: it may be from a newer app.
        const prev = await kvGet<{ since: number; build: string }>(this.unreadableKey());
        if (!prev || since < prev.since)
          await kvSet(this.unreadableKey(), { since, build: BUILD.commit });
        heldForUpdate.value = true;
      }
      if (held) {
        const from = await kvGet<number>(this.repullKey());
        if (from === undefined || since < from) await kvSet(this.repullKey(), since);
        this.staleKeys();
      }
      this.changed(
        page.envelopes.map((e) => e.id),
        incoming,
      );
      if (since <= this.seen) this.seen = page.cursor;
      since = page.cursor;
      await kvSet(this.cursorKey(), since);
      if (!page.more) {
        this.caught = true;
        startArrivals();
        return;
      }
    }
  }
}
