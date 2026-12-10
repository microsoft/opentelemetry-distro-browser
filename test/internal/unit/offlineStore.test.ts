// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OfflineStore, type OfflineStoreOptions } from "../../../src/storage/offlineStore.js";

const factory = globalThis.indexedDB;
let namespace: string;
const databases = new Set<string>();

function createStore(options: OfflineStoreOptions = {}, name = namespace): OfflineStore {
  databases.add(`opentelemetry-offline|${name}`);
  return new OfflineStore(name, { enabled: true, ...options });
}

function openDatabase(name = namespace, version = 1): Promise<IDBDatabase> {
  const database = `opentelemetry-offline|${name}`;
  databases.add(database);
  return new Promise((resolve, reject) => {
    const request = factory.open(database, version);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("batches")) {
        request.result.createObjectStore("batches", { keyPath: "id", autoIncrement: true });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function seed(records: unknown[]): Promise<void> {
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("batches", "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      for (const record of records) transaction.objectStore("batches").put(record);
    });
  } finally {
    database.close();
  }
}

async function rawRecords(): Promise<unknown[]> {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("batches");
      const request = transaction.objectStore("batches").getAll();
      transaction.oncomplete = () => resolve(request.result as unknown[]);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

beforeEach(() => {
  namespace = crypto.randomUUID();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(
    [...databases].map(
      (name) =>
        new Promise<void>((resolve, reject) => {
          const request = factory.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(new Error("Offline test left a connection open."));
        }),
    ),
  );
  databases.clear();
});

describe("offline batch storage", () => {
  it("does not access IndexedDB without explicit enablement", async () => {
    const open = vi.spyOn(factory, "open");
    for (const options of [{}, { enabled: false }]) {
      const store = new OfflineStore(namespace, options);
      expect(await store.add("private telemetry")).toBeUndefined();
      expect(await store.read()).toEqual([]);
      expect(await store.remove(1)).toBe(false);
      expect(await store.clear()).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("opens lazily and recovers unchanged batches through a new store instance", async () => {
    const open = vi.spyOn(factory, "open");
    const store = createStore();
    expect(open).not.toHaveBeenCalled();
    const body = '[{"time":"2026-12-09","tags":{"ai.user.id":"original"}}]';
    const before = Date.now();
    const id = await store.add(body);
    const batches = await createStore().read();
    expect(batches).toEqual([{ id, createdAt: expect.any(Number), body }]);
    expect(batches[0].createdAt).toBeGreaterThanOrEqual(before);
    expect(await store.read()).toEqual(batches);
    expect(await store.remove(id!)).toBe(true);
    expect(await createStore().read()).toEqual([]);
  });

  it("isolates reads, acknowledgements and clearing by namespace", async () => {
    const first = createStore();
    const other = createStore({}, `${namespace}|other-destination`);
    const id = await first.add("first");
    await other.add("other");
    expect(await first.remove(id!)).toBe(true);
    expect((await other.read()).map((batch) => batch.body)).toEqual(["other"]);
    await first.add("new");
    expect(await first.clear()).toBe(true);
    expect(await first.read()).toEqual([]);
    expect((await other.read()).map((batch) => batch.body)).toEqual(["other"]);
  });

  it("evicts the oldest batches by count even when their timestamps are equal", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const store = createStore({ maxBatches: 2 });
    await store.add("oldest");
    await store.add("middle");
    await store.add("newest");
    expect((await store.read()).map((batch) => batch.body)).toEqual(["middle", "newest"]);
    expect(await rawRecords()).toHaveLength(2);
  });

  it("bounds UTF-8 bytes and rejects oversized batches without evicting valid data", async () => {
    const store = createStore({ maxBytes: 8 });
    await store.add("1234");
    await store.add("😀");
    expect(await store.read()).toHaveLength(2);
    expect(await store.add("😀😀😀")).toBeUndefined();
    expect(await store.read()).toHaveLength(2);
    await store.add("ééé");
    expect((await store.read()).map((batch) => batch.body)).toEqual(["ééé"]);
    expect(await rawRecords()).toHaveLength(1);
  });

  it("removes expired records at the exact deadline without extending their age on reads", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const store = createStore({ maxAgeMs: 100 });
    await store.add("old");
    clock.mockReturnValue(now + 99);
    expect((await store.read())[0].createdAt).toBe(now);
    clock.mockReturnValue(now + 100);
    expect(await store.read()).toEqual([]);
    expect(await rawRecords()).toEqual([]);
  });

  it("prunes expired records during writes and applies reduced limits on recovery", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const store = createStore({ maxAgeMs: 100 });
    await store.add("expired");
    clock.mockReturnValue(now + 100);
    await store.add("first");
    await store.add("second");
    expect(await rawRecords()).toHaveLength(2);
    expect((await createStore({ maxBatches: 1 }).read()).map((batch) => batch.body)).toEqual([
      "second",
    ]);
    expect(await rawRecords()).toHaveLength(1);
  });

  it("keeps concurrent instances within one atomic capacity limit", async () => {
    const stores = Array.from({ length: 10 }, () => createStore({ maxBatches: 3 }));
    const ids = await Promise.all(stores.map((store, index) => store.add(String(index))));
    expect(ids.every((id) => typeof id === "number")).toBe(true);
    expect(new Set(ids).size).toBe(10);
    const batches = await createStore().read();
    expect(batches.map((batch) => batch.id)).toEqual(
      (ids as number[]).sort((left, right) => left - right).slice(-3),
    );
    expect(await rawRecords()).toHaveLength(3);
  });

  it("discards invalid metadata, incompatible versions and expired records", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const valid = { version: 1, createdAt: now, body: "valid", bytes: 5 };
    await seed([
      { ...valid, id: 1 },
      { ...valid, id: 2, version: 2 },
      { ...valid, id: 3, createdAt: now + 1 },
      { ...valid, id: 4, createdAt: NaN },
      { ...valid, id: 5, createdAt: now - 100 },
      { ...valid, id: 6, bytes: 1 },
      { ...valid, id: 7, body: {} },
      { ...valid, id: 8, body: "", bytes: 0 },
      { ...valid, id: 9, body: "x".repeat(11), bytes: 11 },
      { ...valid, id: "10" },
    ]);
    expect(await createStore({ maxAgeMs: 100, maxBytes: 10 }).read()).toEqual([
      { id: 1, createdAt: now, body: "valid" },
    ]);
    expect(await rawRecords()).toEqual([{ ...valid, id: 1 }]);
  });

  it("does not erase existing data when a later instance has storage disabled", async () => {
    await createStore().add("retained");
    const disabled = createStore({ enabled: false });
    expect(await disabled.clear()).toBe(false);
    expect(await disabled.read()).toEqual([]);
    expect((await createStore().read()).map((batch) => batch.body)).toEqual(["retained"]);
  });

  it.each([0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid limits (%s) before accessing storage",
    (value) => {
      const open = vi.spyOn(factory, "open");
      for (const key of ["maxBytes", "maxBatches", "maxAgeMs"]) {
        expect(() => createStore({ [key]: value })).toThrow(RangeError);
      }
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("rejects empty payloads and invalid acknowledgement IDs without accessing storage", async () => {
    const open = vi.spyOn(factory, "open");
    const store = createStore();
    expect(await store.add("")).toBeUndefined();
    for (const id of [0, -1, 0.5, NaN, Infinity]) expect(await store.remove(id)).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("isolates unavailable storage and throwing diagnostics, warning once without payloads", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {
      throw new Error("diagnostic failure");
    });
    const store = createStore();
    expect(await store.add("secret payload")).toBeUndefined();
    expect(await store.read()).toEqual([]);
    expect(await store.remove(1)).toBe(false);
    expect(await store.clear()).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "Offline telemetry storage unavailable; continuing without persistence.",
    );
  });

  it("handles security failures and database version errors without rejecting", async () => {
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {});
    const open = vi.spyOn(factory, "open").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(await createStore().add("batch")).toBeUndefined();
    open.mockRestore();
    (await openDatabase(namespace, 2)).close();
    expect(await createStore().read()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("rolls back both insertion and eviction if a transaction aborts", async () => {
    const store = createStore({ maxBatches: 1 });
    await store.add("original");
    vi.spyOn(diag, "warn").mockImplementation(() => {});
    const originalDelete = IDBCursor.prototype.delete;
    const remove = vi.spyOn(IDBCursor.prototype, "delete").mockImplementation(function (
      this: IDBCursor,
    ) {
      const request = originalDelete.call(this);
      const transaction = (this.source as IDBObjectStore).transaction;
      request.onsuccess = () => transaction.abort();
      return request;
    });
    expect(await store.add("replacement")).toBeUndefined();
    remove.mockRestore();
    expect((await store.read()).map((batch) => batch.body)).toEqual(["original"]);
  });
});
