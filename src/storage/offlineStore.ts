// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";

const DATABASE_PREFIX = "opentelemetry-offline|";
const STORE = "batches";
const STORAGE_TIMEOUT_MS = 5_000;

/** Internal storage policy. Nothing is opened unless enabled is explicitly true. */
export interface OfflineStoreOptions {
  readonly enabled?: boolean;
  readonly maxBytes?: number;
  readonly maxBatches?: number;
  readonly maxAgeMs?: number;
}

export interface OfflineBatch {
  readonly id: number;
  readonly createdAt: number;
  readonly body: string;
}

interface StoredBatch extends OfflineBatch {
  readonly version: 1;
  readonly bytes: number;
}

/**
 * Internal, opt-in storage for serialized batches; it does not send telemetry.
 * The caller supplies a namespace scoped to the application and validated destination.
 * Reads are non-destructive: callers own replay and delivery-payload validation.
 * Capacity covers UTF-8 payload bytes, with a separate record-count bound for metadata.
 * Each operation closes its connection and reports success only after transaction commit.
 */
export class OfflineStore {
  readonly #name: string;
  readonly #enabled: boolean;
  readonly #maxBytes: number;
  readonly #maxBatches: number;
  readonly #maxAgeMs: number;
  #warned = false;

  public constructor(namespace: string, options: OfflineStoreOptions = {}) {
    this.#name = DATABASE_PREFIX + namespace;
    this.#enabled = options.enabled === true;
    this.#maxBytes = options.maxBytes ?? 1024 * 1024;
    this.#maxBatches = options.maxBatches ?? 100;
    this.#maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
    for (const value of [this.#maxBytes, this.#maxBatches, this.#maxAgeMs]) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError("Offline storage limits must be positive safe integers.");
      }
    }
  }

  /** Returns the committed batch ID, or undefined when disabled, oversized or unavailable. */
  public add(body: string): Promise<number | undefined> {
    if (!this.#enabled || !body || body.length > this.#maxBytes) {
      return Promise.resolve(undefined);
    }
    const bytes = new TextEncoder().encode(body).byteLength;
    if (bytes > this.#maxBytes) return Promise.resolve(undefined);
    const createdAt = Date.now();
    return this.#run<number | undefined>(undefined, (store, result) => {
      const request = store.add({ version: 1, createdAt, body, bytes });
      request.onsuccess = () => {
        const id = request.result as number;
        this.#prune(store, createdAt, () => result(id));
      };
    });
  }

  /** Returns oldest-first batches, removing expired, invalid and over-capacity records. */
  public read(): Promise<OfflineBatch[]> {
    return this.#run<OfflineBatch[]>([], (store, result) => {
      this.#prune(store, Date.now(), result);
    });
  }

  /** Removes a stored batch by ID; the caller decides when it is safe to remove. */
  public remove(id: number): Promise<boolean> {
    if (!Number.isSafeInteger(id) || id <= 0) return Promise.resolve(false);
    return this.#run(false, (store, result) => {
      store.delete(id);
      result(true);
    });
  }

  /** Clears only this namespace. Disabled stores do not access or erase browser data. */
  public clear(): Promise<boolean> {
    return this.#run(false, (store, result) => {
      store.clear();
      result(true);
    });
  }

  #prune(store: IDBObjectStore, now: number, done: (batches: OfflineBatch[]) => void): void {
    const batches: OfflineBatch[] = [];
    let bytes = 0;
    let full = false;
    // Auto-incremented IDs preserve enqueue order, including equal timestamps.
    const request = store.openCursor(null, "prev");
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        done(batches.reverse());
        return;
      }
      const batch = this.#validate(cursor.value as unknown, now);
      if (
        !batch ||
        full ||
        (full = batches.length >= this.#maxBatches || bytes + batch.bytes > this.#maxBytes)
      ) {
        cursor.delete();
      } else {
        batches.push({ id: batch.id, createdAt: batch.createdAt, body: batch.body });
        bytes += batch.bytes;
      }
      cursor.continue();
    };
  }

  #validate(value: unknown, now: number): StoredBatch | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const batch = value as Partial<StoredBatch>;
    if (
      batch.version !== 1 ||
      !Number.isSafeInteger(batch.id) ||
      (batch.id ?? 0) <= 0 ||
      !Number.isSafeInteger(batch.createdAt) ||
      (batch.createdAt ?? -1) < 0 ||
      (batch.createdAt ?? Infinity) > now ||
      now - (batch.createdAt ?? 0) >= this.#maxAgeMs ||
      typeof batch.body !== "string" ||
      !batch.body ||
      batch.body.length > this.#maxBytes ||
      batch.bytes !== new TextEncoder().encode(batch.body).byteLength ||
      batch.bytes > this.#maxBytes
    ) {
      return undefined;
    }
    return batch as StoredBatch;
  }

  #run<T>(
    fallback: T,
    operation: (store: IDBObjectStore, result: (value: T) => void) => void,
  ): Promise<T> {
    if (!this.#enabled) return Promise.resolve(fallback);
    return new Promise((resolve) => {
      let database: IDBDatabase | undefined;
      let transaction: IDBTransaction | undefined;
      let finished = false;
      let result = fallback;
      const finish = (success: boolean): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (!success) {
          try {
            transaction?.abort();
          } catch {
            // A failed transaction may already have aborted.
          }
          this.#warn();
        }
        database?.close();
        resolve(success ? result : fallback);
      };
      const timer = setTimeout(() => finish(false), STORAGE_TIMEOUT_MS);
      try {
        const request = globalThis.indexedDB.open(this.#name, 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
        };
        request.onblocked = () => finish(false);
        request.onerror = () => finish(false);
        request.onsuccess = () => {
          database = request.result;
          // An open request cannot be cancelled; close a connection arriving after the deadline.
          if (finished) {
            database.close();
            return;
          }
          try {
            transaction = database.transaction(STORE, "readwrite");
            transaction.oncomplete = () => finish(true);
            transaction.onabort = () => finish(false);
            operation(transaction.objectStore(STORE), (value) => {
              result = value;
            });
          } catch {
            finish(false);
          }
        };
      } catch {
        finish(false);
      }
    });
  }

  #warn(): void {
    if (this.#warned) return;
    this.#warned = true;
    try {
      diag.warn("Offline telemetry storage unavailable; continuing without persistence.");
    } catch {
      // Diagnostic callbacks must not turn a storage failure into an application failure.
    }
  }
}
