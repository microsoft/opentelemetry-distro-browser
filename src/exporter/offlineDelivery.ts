// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import {
  OfflineStore,
  StorageProviders,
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

// Best-effort cleanup across clients using this SDK copy, not across tabs or reloads.
const acknowledgedBatches = new Set<string>();
const MAX_ACKNOWLEDGED_BATCHES = 1_024;

class OfflineDelivery implements OfflinePolicy {
  readonly #store: OfflineStore;
  readonly #recovery: OfflineStore[];
  readonly #lockName: string;
  readonly #lifetime: number;
  readonly #stop = new AbortController();
  readonly #onOnline = (): void => {
    void this.replay();
  };
  #pending: Promise<void> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #retryAt = 0;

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
      for (const store of [this.#store, ...this.#recovery]) {
        if (this.destination.signal.aborted || backup?.owns() === false) return false;
        const id = await store.add(body, 0, retryAt);
        if (id === undefined) continue;
        if (backup) {
          const owns = backup.owns();
          if (owns) backup.settle(undefined);
          if (!owns || backup.retain()) {
            // The session copy was already adopted or could not be retired.
            if (!(await store.remove(id)))
              diag.warn("Azure Monitor offline delivery could not roll back a session handoff.");
            return false;
          }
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
    id = buffer?.add(body),
  ): Promise<SenderResultType> {
    const backup = buffer &&
      id !== undefined && {
        owns: () => buffer.owns(id),
        retain: () => buffer.retain(id),
        settle: (remaining: string | undefined) =>
          buffer.settle(id, remaining ?? "", remaining !== undefined),
      };
    if (id !== undefined) buffer?.begin(id);
    try {
      if ((await this.#send(body, envelopes, false, undefined, backup || undefined)) !== undefined)
        throw new Error("Azure Monitor batch could not be sent or stored.");
      return { transport: "fetch", statusCode: 200, result: "" };
    } finally {
      if (id !== undefined) buffer?.end(id);
    }
  }

  /** One in-flight replay per client; the Web Lock also spans clients and tabs. */
  public readonly replay = (): Promise<void> => {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    if (this.#pending) return this.#pending;
    if (this.#stop.signal.aborted || globalThis.navigator.onLine === false)
      return Promise.resolve();
    if (isUnloading()) {
      this.#scheduleReplay();
      return Promise.resolve();
    }
    this.#pending = this.#replay().then((complete) => {
      this.#pending = undefined;
      if (complete !== true) this.#scheduleReplay(complete);
    });
    return this.#pending;
  };

  public dispose(): Promise<void> | undefined {
    globalThis.removeEventListener("online", this.#onOnline);
    globalThis.removeEventListener("pageshow", this.#onOnline);
    clearTimeout(this.#retry);
    this.#stop.abort();
    return this.#pending;
  }

  async #replay(): Promise<true | number | undefined> {
    // Let waiting writers run between batches, without allowing eviction during a send.
    for (let count = 0; count < 10; count++) {
      const state = await this.#locked(async () => {
        if (this.#stop.signal.aborted) return true;
        if (isUnloading()) return 5_000;
        const now = Date.now();
        let unavailable = false;
        const entries = (
          await Promise.all(
            [this.#store, ...this.#recovery].map(async (store) => {
              const batches = await store.read(() => {
                unavailable = true;
              });
              return batches.map((batch) => ({ store, batch }));
            }),
          )
        ).flat();
        const entry = entries
          .filter(
            ({ batch }) =>
              acknowledgedBatches.has(this.#acknowledgementKey(batch.id)) ||
              now - batch.createdAt >= this.#lifetime ||
              (batch.retryAt ?? 0) <= now,
          )
          .sort((a, b) => a.batch.createdAt - b.batch.createdAt)[0];
        if (this.#stop.signal.aborted) return true;
        if (isUnloading()) return 5_000;
        if (!entry) {
          if (!entries.length) return unavailable ? 60_000 : true;
          const next = entries.reduce(
            (deadline, { batch }) =>
              Math.min(deadline, batch.retryAt ?? now, batch.createdAt + this.#lifetime),
            unavailable ? now + 60_000 : Infinity,
          );
          return Math.max(1, next - now);
        }
        const { batch, store } = entry;
        const key = this.#acknowledgementKey(batch.id);
        const envelopes =
          !acknowledgedBatches.has(key) && now - batch.createdAt < this.#lifetime
            ? decode(batch.body, this.destination.instrumentationKey)
            : undefined;
        let retryAt: number | undefined;
        const outstanding = envelopes
          ? await this.#send(batch.body, envelopes, true, (deadline) => {
              retryAt = deadline;
            })
          : undefined;
        if (outstanding === undefined) {
          if (!(await store.remove(batch.id))) {
            acknowledgedBatches.add(key);
            if (acknowledgedBatches.size > MAX_ACKNOWLEDGED_BATCHES) {
              const oldest = acknowledgedBatches.values().next();
              if (!oldest.done) acknowledgedBatches.delete(oldest.value);
            }
            return 5_000;
          }
          acknowledgedBatches.delete(key);
        } else {
          const deadline = Math.max(Date.now() + 5_000, retryAt ?? Date.now() + 60_000);
          if (
            !(await store.replace(batch.id, outstanding, deadline)) &&
            !(await store.replace(batch.id, outstanding, deadline))
          ) {
            // Delivery is best effort: a persistent storage failure can leave the old batch.
            diag.warn("Azure Monitor offline replay could not update a partially accepted batch.");
            return 60_000;
          }
        }
        return "next";
      });
      if (state !== "next") return state;
    }
    return 5_000;
  }

  #acknowledgementKey(id: string): string {
    return JSON.stringify([this.#lockName, id]);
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
  ): Promise<string | undefined> {
    const { sender, signal, stats, classify } = this.destination;
    let remaining: string | undefined = body;
    if (globalThis.navigator.onLine === false) {
      if (replay) return body;
      if (await this.#save(body, undefined, backup)) return undefined;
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
        signal: replay
          ? AbortSignal.any([signal, this.#stop.signal, AbortSignal.timeout(5_000)])
          : signal,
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
