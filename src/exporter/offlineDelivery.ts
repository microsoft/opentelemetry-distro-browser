// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import {
  OfflineStore,
  StorageProviders,
  type OfflineBatch,
  type OfflineStoreOptions,
} from "../storage/offlineStore.js";
import { isRetriable } from "./breezeUtils.js";
import { isUnloading } from "./common.js";
import type { OfflineDestination, OfflinePolicy } from "./base.js";
import type { SenderResultType } from "./sender.js";
import type { SessionBuffer } from "./sessionBuffer.js";
import type { AzureMonitorEnvelope } from "./telemetryModels.js";

interface OfflineBackup {
  readonly owns: () => boolean;
  readonly retain: () => boolean;
  readonly settle: (body: string | undefined) => void;
  readonly retire: () => boolean;
}

export function createOfflineDelivery(
  destination: OfflineDestination,
  options: OfflineStoreOptions,
): OfflinePolicy | undefined {
  if (
    options.enabled === true &&
    options.providers?.length !== 0 &&
    typeof AbortSignal.any === "function" &&
    typeof AbortSignal.timeout === "function"
  )
    return new OfflineDelivery(destination, options);
  return undefined;
}

interface PendingUpdate {
  readonly original: OfflineBatch;
  readonly body: string;
  readonly retryAt: number;
}

interface PendingSettlement {
  readonly update: PendingUpdate | null;
  readonly repairAt: number;
  expiry?: ReturnType<typeof setTimeout>;
}

// Best-effort repair across clients using this SDK copy, not across tabs or reloads.
// Null marks a batch that only needs removal.
const pendingSettlements = new Map<string, PendingSettlement>();
const MAX_PENDING_SETTLEMENTS = 1_024;

function forgetSettlement(key: string): void {
  clearTimeout(pendingSettlements.get(key)?.expiry);
  pendingSettlements.delete(key);
}

function expireSettlement(key: string, settlement: PendingSettlement, delay: number): void {
  const interval = Math.min(2_147_483_647, Math.max(0, delay));
  settlement.expiry = setTimeout(() => {
    if (pendingSettlements.get(key) !== settlement) return;
    if (delay > interval) expireSettlement(key, settlement, delay - interval);
    else forgetSettlement(key);
  }, interval);
}

function rememberSettlement(key: string, update: PendingUpdate | null, expiresAt: number): number {
  forgetSettlement(key);
  const repairAt = Date.now() + (update ? 60_000 : 5_000);
  const settlement = { update, repairAt };
  pendingSettlements.set(key, settlement);
  expireSettlement(key, settlement, expiresAt - Date.now());
  if (pendingSettlements.size > MAX_PENDING_SETTLEMENTS) {
    const oldest = pendingSettlements.keys().next();
    if (!oldest.done) forgetSettlement(oldest.value);
  }
  return repairAt;
}

class OfflineDelivery implements OfflinePolicy {
  readonly #store: OfflineStore;
  readonly #recovery: OfflineStore[];
  readonly #lockName: string;
  readonly #lifetime: number;
  #cooldown = 0;
  readonly #stop = new AbortController();
  readonly #onOnline = (): void => {
    void this.replay();
  };
  #pending: Promise<void> | undefined;
  #replayRequested = false;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #retryAt = 0;
  readonly #adopted = new Set<() => Promise<void>>();

  public constructor(
    private readonly destination: OfflineDestination,
    options: OfflineStoreOptions,
  ) {
    this.#store = new OfflineStore(destination.namespace, options, destination.signal);
    const providers = (
      options.providers ?? [StorageProviders.LocalStorage, StorageProviders.IndexedDb]
    ).slice(0, 2);
    // An earlier tab may have used a different primary under this same configuration.
    this.#recovery =
      providers[0] === providers[1] || providers.length < 2
        ? []
        : providers.map(
            (provider) =>
              new OfflineStore(
                destination.namespace,
                { ...options, autoClean: false, providers: [provider] },
                destination.signal,
              ),
          );
    this.#lockName = `opentelemetry-offline|${JSON.stringify([options.storageKeyPrefix ?? "", destination.namespace])}`;
    this.#lifetime = options.inStorageMaxTime || 604_800_000;
    globalThis.addEventListener("online", this.#onOnline);
    globalThis.addEventListener("pageshow", this.#onOnline);
  }

  async #save(body: string, retryAt?: number, backup?: OfflineBackup): Promise<boolean> {
    const saved = await this.#locked(async () => {
      if (retryAt !== undefined) await this.#shareCooldown(retryAt);
      const protectedIds = await this.#claimedIds();
      for (const store of [this.#store, ...this.#recovery]) {
        if (this.destination.signal.aborted || backup?.owns() === false) return false;
        const createdAt = Date.now();
        const id = await store.add(body, 0, retryAt, protectedIds);
        if (id === undefined) continue;
        if (backup && !backup.retire()) {
          // The session copy was already adopted or could not be retired.
          if (!(await store.remove(id))) {
            rememberSettlement(this.#settlementKey(id), null, createdAt + this.#lifetime);
            this.#scheduleReplay();
            diag.warn("Azure Monitor offline delivery could not roll back a session handoff.");
          }
          return false;
        }
        return true;
      }
      return false;
    }, true);
    if (saved) this.#scheduleReplay();
    return saved ?? false;
  }

  #scheduleReplay(delay = 5_000): void {
    const deadline = Date.now() + delay;
    if (
      (this.#retry === undefined || deadline < this.#retryAt) &&
      !this.#stop.signal.aborted &&
      globalThis.navigator.onLine !== false
    ) {
      clearTimeout(this.#retry);
      this.#retryAt = deadline;
      this.#retry = setTimeout(this.#onOnline, Math.min(delay, 2_147_483_647));
    }
  }

  public async send(
    body: string,
    envelopes: readonly AzureMonitorEnvelope[],
    buffer?: SessionBuffer,
    id?: number,
  ): Promise<SenderResultType> {
    // An explicit ID is supplied only for a batch adopted from the previous document.
    const adopted = id !== undefined;
    id ??= buffer?.add(body);
    const backup = buffer &&
      id !== undefined && {
        owns: () => buffer.owns(id),
        retain: () => buffer.retain(id),
        retire: () => buffer.settle(id, "", false, true) === true,
        settle: (remaining: string | undefined) =>
          buffer.settle(id, remaining ?? "", remaining !== undefined),
      };
    if (id !== undefined) {
      buffer?.begin(id);
      if (adopted) buffer?.preserveOnDispose(id);
    }
    const attempt = async (): Promise<void> => {
      try {
        if (adopted && (this.#stop.signal.aborted || !backup || !backup.owns())) return;
        const cooldown = adopted ? await this.#locked(() => this.#readCooldown(), true) : 0;
        if (adopted && cooldown === undefined && !this.#stop.signal.aborted) {
          this.#adopted.add(attempt);
          this.#scheduleReplay();
          return;
        }
        if (adopted && this.#stop.signal.aborted) return;
        if (
          (await this.#send(body, envelopes, false, undefined, backup || undefined, cooldown)) !==
          undefined
        )
          throw new Error("Azure Monitor batch could not be sent or stored.");
      } catch (error) {
        if (adopted && !this.#stop.signal.aborted && backup && backup.owns() && backup.retain()) {
          this.#adopted.add(attempt);
          this.#scheduleReplay();
          return;
        }
        throw error;
      } finally {
        if (id !== undefined && !this.#adopted.has(attempt)) buffer?.end(id);
      }
    };
    await attempt();
    return { transport: "fetch", statusCode: 200, result: "" };
  }

  /** One in-flight replay per client; batch claims also span clients and tabs. */
  public readonly replay = (): Promise<void> => {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    if (this.#pending) {
      this.#replayRequested = true;
      return this.#pending;
    }
    if (this.#stop.signal.aborted || globalThis.navigator.onLine === false)
      return Promise.resolve();
    if (isUnloading()) {
      this.#scheduleReplay();
      return Promise.resolve();
    }
    const adopted = [...this.#adopted];
    this.#adopted.clear();
    this.#pending = Promise.all([
      this.#replay(),
      Promise.allSettled(adopted.map((attempt) => attempt())),
    ]).then(([complete]) => {
      this.#pending = undefined;
      if (this.#replayRequested) {
        this.#replayRequested = false;
        return this.replay();
      }
      if (complete !== true) this.#scheduleReplay(complete);
    });
    return this.#pending;
  };

  public dispose(): Promise<void> | undefined {
    globalThis.removeEventListener("online", this.#onOnline);
    globalThis.removeEventListener("pageshow", this.#onOnline);
    clearTimeout(this.#retry);
    this.#stop.abort();
    this.#adopted.clear();
    return this.#pending;
  }

  async #replay(): Promise<true | number | undefined> {
    const skipped = new Set<string>();
    let repairAt = Infinity;
    // Hold the queue lock for selection and settlement, not while waiting for transport.
    for (let count = 0; count < 10; count++) {
      const state = await this.#locked(async () => {
        if (this.#stop.signal.aborted) return true;
        if (isUnloading()) return 5_000;
        const now = Date.now();
        const stores = [this.#store, ...this.#recovery];
        let unavailable = false;
        const [deadline, stored] = await Promise.all([
          this.#readCooldown(now),
          Promise.all(
            stores.map(async (store) => {
              const batches = await store.read(() => {
                unavailable = true;
              });
              return batches.map((batch) => ({ store, batch }));
            }),
          ),
        ]);
        if (deadline === undefined) return 5_000;
        const cooldown = deadline;
        // While we hold the queue lock, other clients can release claims but cannot start new ones.
        const claimed = await this.#claimedIds();
        const entries = stored
          .flat()
          .filter(({ batch }) => {
            if (!claimed.has(batch.id)) return !skipped.has(batch.id);
            repairAt = Math.min(repairAt, now + 5_000);
            return false;
          })
          .map((entry) => {
            const key = this.#settlementKey(entry.batch.id);
            return { ...entry, key, pending: pendingSettlements.get(key) };
          });
        const entry = entries
          .filter(
            ({ batch, pending }) =>
              pending !== undefined ||
              now - batch.createdAt >= this.#lifetime ||
              Math.max(cooldown, batch.retryAt ?? 0) <= now,
          )
          .sort(
            (a, b) =>
              priority(a.pending) - priority(b.pending) || a.batch.createdAt - b.batch.createdAt,
          )[0];
        // Give an overdue repair the first slot; ready batches get the rest before repairs.
        function priority(pending?: PendingSettlement): number {
          if (!pending) return 0;
          return count === 0 && pending.repairAt <= now
            ? pending.repairAt - now - 1
            : pending.repairAt;
        }
        if (this.#stop.signal.aborted) return true;
        if (isUnloading()) return 5_000;
        if (!entry) {
          const next = entries.reduce(
            (deadline, { batch }) =>
              Math.min(
                deadline,
                Math.max(cooldown, batch.retryAt ?? now),
                batch.createdAt + this.#lifetime,
              ),
            Math.min(repairAt, unavailable ? now + 60_000 : Infinity),
          );
          return next === Infinity ? true : Math.max(1, next - now);
        }
        const { batch, store, key } = entry;
        let pending = entry.pending?.update;
        if (
          pending &&
          (pending.original.body !== batch.body || pending.original.retryAt !== batch.retryAt)
        ) {
          // A different tab already changed the durable record. Do not overwrite its progress.
          forgetSettlement(key);
          pending = undefined;
        }
        const expired = now - batch.createdAt >= this.#lifetime;
        if (pending === undefined && !expired && Math.max(cooldown, batch.retryAt ?? 0) > now)
          return "next";
        const envelopes =
          pending === undefined && !expired
            ? decode(batch.body, this.destination.instrumentationKey)
            : undefined;
        const settle = async (update: PendingUpdate | null, settled?: boolean): Promise<void> => {
          if (settled === undefined) {
            settled = update
              ? (await store.replace(batch.id, update.body, update.retryAt)) ||
                (pending === undefined &&
                  (await store.replace(batch.id, update.body, update.retryAt)))
              : await store.remove(batch.id);
          }
          if (settled) forgetSettlement(key);
          else {
            const nextRepair = rememberSettlement(key, update, batch.createdAt + this.#lifetime);
            skipped.add(batch.id);
            repairAt = Math.min(repairAt, nextRepair);
            if (update && pending === undefined)
              diag.warn(
                "Azure Monitor offline replay could not update a partially accepted batch.",
              );
          }
        };
        const claim = await this.#claim(key, async () => {
          if (!envelopes) return settle(expired ? null : (pending ?? null));
          let retryAt: number | undefined;
          const outstanding = await this.#send(batch.body, envelopes, true, (retryDeadline) => {
            if (retryDeadline > Math.max(retryAt ?? 0, Date.now()))
              void this.#locked(() => this.#shareCooldown(retryDeadline), true);
            retryAt = retryDeadline;
          });
          const update =
            outstanding === undefined
              ? null
              : {
                  original: batch,
                  body: outstanding,
                  retryAt: Math.max(Date.now() + 5_000, retryAt ?? Date.now() + 60_000),
                };
          const settled = await this.#locked(async () => {
            if (retryAt !== undefined) await this.#shareCooldown(retryAt);
            await settle(update);
            return true;
          }, true);
          if (!settled) await settle(update, false);
        });
        if (claim && !envelopes) await claim.done;
        if (!claim) {
          skipped.add(batch.id);
          repairAt = Math.min(repairAt, now + 5_000);
        }
        return claim && envelopes ? claim : "next";
      });
      if (typeof state === "object") {
        await state.done;
        continue;
      }
      if (state !== "next") return state;
    }
    return 5_000;
  }

  #settlementKey(id: string): string {
    return this.#claimPrefix() + id;
  }

  #claimPrefix(): string {
    return `${this.#lockName}|batch|`;
  }

  async #claimedIds(): Promise<Set<string>> {
    const prefix = this.#claimPrefix();
    const { held } = await globalThis.navigator.locks.query();
    return new Set(
      held?.flatMap(({ name }) => (name?.startsWith(prefix) ? [name.slice(prefix.length)] : [])),
    );
  }

  #claim(
    key: string,
    operation: () => Promise<void>,
  ): Promise<{ done: Promise<void> } | undefined> {
    const locks = globalThis.navigator.locks;
    return new Promise((resolve) => {
      const done = locks
        .request(key, { ifAvailable: true }, async (lock) => {
          if (!lock) return resolve(undefined);
          resolve({ done });
          await operation();
        })
        .then(
          () => {},
          () => resolve(undefined),
        );
    });
  }

  async #readCooldown(now = Date.now()): Promise<number | undefined> {
    const deadlines = await Promise.all(
      [this.#store, ...this.#recovery].map((store) => store.readCooldown(now)),
    );
    const readable = deadlines.filter((deadline) => deadline !== undefined);
    if (readable.length) return (this.#cooldown = Math.max(this.#cooldown, ...readable));
    return undefined;
  }

  async #shareCooldown(deadline: number, current?: number): Promise<void> {
    const now = Date.now();
    if (deadline <= now) return;
    const stores = [this.#store, ...this.#recovery];
    current ??= (await this.#readCooldown(now)) ?? this.#cooldown;
    this.#cooldown = Math.max(this.#cooldown, current, deadline);
    if (deadline >= current) {
      const written = await Promise.all(stores.map((store) => store.writeCooldown(this.#cooldown)));
      if (!written.includes(true)) diag.warn("Azure Monitor could not share the replay cooldown.");
    }
  }

  async #locked<T>(operation: () => Promise<T>, settle = false): Promise<T | undefined> {
    try {
      // Without a lock, do not claim a durable write or send an uncoordinated replay.
      const timeout = AbortSignal.timeout(settle ? 10_000 : 1_000);
      return await globalThis.navigator.locks?.request(
        this.#lockName,
        {
          signal: AbortSignal.any([settle ? this.destination.signal : this.#stop.signal, timeout]),
        },
        async () => (!settle && this.#stop.signal.aborted ? undefined : await operation()),
      );
    } catch {
      return undefined;
    }
  }
  /** Returns the outstanding body for replay, or undefined once sent or durably saved. */
  async #send(
    body: string,
    envelopes: readonly AzureMonitorEnvelope[],
    replay: boolean,
    onRetryAfter?: (retryAt: number) => void,
    backup?: OfflineBackup,
    cooldown = 0,
  ): Promise<string | undefined> {
    const { sender, signal, stats, classify } = this.destination;
    let remaining: string | undefined = body;
    const deferred = cooldown > Date.now();
    if (globalThis.navigator.onLine === false || deferred) {
      if (replay) return body;
      if (await this.#save(body, deferred ? cooldown : undefined, backup)) return undefined;
      if (backup?.owns() !== false && !backup?.retain())
        stats?.countEnvelopes("Dropped", envelopes, "CLIENT_EXCEPTION");
      return body;
    }
    let saved = false;
    let permanentErrors = 0;
    let retryAt: number | undefined;
    let result: SenderResultType;
    try {
      result = await sender.send({
        body: new TextEncoder().encode(body),
        contentType: "application/json",
        envelopes,
        signal: replay ? AbortSignal.any([signal, this.#stop.signal]) : signal,
        retry: !replay,
        offlineReplay: replay,
        active: replay ? () => !isUnloading() : backup?.owns,
        onPartial: (rest) => {
          remaining = rest.length ? JSON.stringify(rest) : undefined;
          backup?.settle(remaining);
        },
        onResponse: (status) => {
          if (!isRetriable(status)) {
            remaining = undefined;
            backup?.settle(undefined);
          }
        },
        onPermanentErrors: (count) => {
          permanentErrors = count;
        },
        onRetryAfter: (deadline) => {
          if (!replay && deadline > Math.max(retryAt ?? 0, Date.now())) {
            // Queue publication before a later replay can acquire the lock, even if this live
            // send eventually succeeds and never needs offline retention.
            void this.#locked(() => this.#shareCooldown(deadline), true);
          }
          retryAt = deadline;
          onRetryAfter?.(deadline);
        },
        retainOffline: async () => {
          if (replay) return true;
          saved = !!remaining && (await this.#save(remaining, retryAt, backup));
          return saved || backup?.retain() === true;
        },
      });
    } catch (error) {
      if (!replay && !saved) throw error;
      if (!replay && permanentErrors)
        throw new Error(`Azure Monitor permanently rejected ${permanentErrors} item(s).`, {
          cause: error,
        });
      return replay ? remaining : undefined;
    }
    if (result.transport === "beacon") return undefined;
    if (!replay && (result.permanentErrors?.length || (!remaining && !saved))) {
      const exported = classify(result);
      if (exported.code === ExportResultCode.FAILED)
        throw exported.error ?? new Error("Azure Monitor export failed.");
    }
    if (!replay && remaining && !saved) {
      const exported = classify(result);
      if (exported.error) throw exported.error;
    }
    return saved ? undefined : remaining;
  }
}

function decode(body: string, instrumentationKey: string): AzureMonitorEnvelope[] | undefined {
  try {
    const data: unknown = JSON.parse(body);
    if (
      Array.isArray(data) &&
      data.length > 0 &&
      data.every((item: unknown) => {
        if (!item || typeof item !== "object") return false;
        const envelope = item as Partial<AzureMonitorEnvelope>;
        return envelope.iKey === instrumentationKey && !!envelope.data?.baseData;
      })
    )
      return data as AzureMonitorEnvelope[];
  } catch {
    // Discard malformed persisted data rather than blocking the queue.
  }
  return undefined;
}
